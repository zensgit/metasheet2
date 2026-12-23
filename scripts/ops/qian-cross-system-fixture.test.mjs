import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { allowBrowserRequest, localOrigin, purchaseEditPermit } from './qian-cross-system-browser.mjs'
import { fixtureMutationIdentity, localDatabase, readArgs, readPrivateJson, validatePlmManifest } from './qian-cross-system-fixture.mjs'
import { positionKey } from './qian-stock-review-config-check.mjs'
import { deriveTargetBinding } from './stock-preparation-derive-target-binding.mjs'
import { makeSyntheticPull } from './qian-cross-system-source.mjs'

test('fixture requires a new loopback database name and rejects connection overrides', () => {
  const database = localDatabase('postgresql://synthetic@127.0.0.1:39541/qian_g4_000000000000')
  assert.equal(database.database, 'qian_g4_000000000000')
  assert.equal(database.host, '127.0.0.1')
  assert.equal(database.port, 39541)
  for (const value of [
    'postgresql://synthetic@127.0.0.1:39541/metasheet',
    'postgresql://synthetic@192.0.2.1:39541/qian_g4_000000000000',
    'postgresql://synthetic@127.0.0.1:39541/qian_g4_000000000000?host=example.invalid',
    'postgresql://synthetic@localhost:39541/qian_g4_000000000000',
  ]) {
    assert.throws(() => localDatabase(value), { code: 'ISOLATED_DATABASE_REQUIRED' })
  }
  assert.throws(() => readArgs(['--output', 'synthetic'], ['--output', '--plm-manifest']), { code: 'INVALID_ARGUMENTS' })
})

test('explicit fixture credentials and schema override inherited pg settings without pgpass', async () => {
  const backendRequire = createRequire(new URL('../../packages/core-backend/package.json', import.meta.url))
  const { Client } = backendRequire('pg')
  const keys = ['PGPASSWORD', 'PGOPTIONS', 'PGPASSFILE']
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    process.env.PGPASSWORD = 'UNUSED_SYNTHETIC_ENV_PASSWORD'
    process.env.PGOPTIONS = '-c search_path=unrelated_sentinel'
    process.env.PGPASSFILE = '/nonexistent-qian-sentinel-pgpass'
    const client = new Client(localDatabase('postgresql://synthetic@127.0.0.1:39541/qian_g4_000000000000'))
    assert.equal(typeof client.password, 'function')
    assert.equal(client.connectionParameters.options, '-c search_path=public')
    await new Promise(resolve => client._checkPgPass(resolve))
    assert.equal(client.password, '')
    assert.equal(client.connectionParameters.password, '')
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})

test('fixture secrets require a regular non-symlink file with mode 0600', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qian-g4-file-test-'))
  try {
    const good = join(directory, 'private.json')
    const publicFile = join(directory, 'public.json')
    const link = join(directory, 'link.json')
    await writeFile(good, '{"synthetic":true}', { mode: 0o600 })
    await writeFile(publicFile, '{}')
    // A restrictive umask would otherwise turn this negative case into a private file.
    await chmod(publicFile, 0o644)
    await symlink(good, link)
    assert.deepEqual(await readPrivateJson(good), { synthetic: true })
    await assert.rejects(readPrivateJson(publicFile), { code: 'PRIVATE_FILE_REQUIRED' })
    await assert.rejects(readPrivateJson(link))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('fixture mutations reject unrelated sheets and arbitrary operations before any database use', () => {
  for (const operation of [
    { type: 'delete-record', positionName: 'left' },
    { type: 'revoke-source', positionName: 'all' },
    { type: 'replace-receipt', positionName: 'right' },
  ]) {
    assert.throws(() => fixtureMutationIdentity({ version: 1, synthetic: true, baseId: 'base_existing' }, operation),
      { code: 'INVALID_FIXTURE_MUTATION' })
  }
})

test('manifest verifies both exact positions instead of accepting a shared component identity', () => {
  const positions = ['left', 'right'].map((name, index) => {
    const reviewKey = String(index).repeat(32)
    const lineId = `synthetic-${name}`
    const lineConfig = `synthetic-config-${name}`
    return { name, reviewKey, lineId, lineConfig, childId: 'synthetic-twin', childConfig: 'synthetic-child-config',
      destinationKey: positionKey(reviewKey, lineId, lineConfig) }
  })
  const fixture = {
    version: 1, synthetic: true, drawingNumber: 'QIAN-SYNTHETIC-BOLT', tenant: 'synthetic', org: 'synthetic',
    rootItemId: 'synthetic-root', beforeBaselineId: 'synthetic-before', afterBaselineId: 'synthetic-after', positions,
  }
  assert.equal(validatePlmManifest(fixture), fixture)
  assert.throws(() => validatePlmManifest({
    ...fixture, positions: [positions[0], { ...positions[1], destinationKey: positions[0].destinationKey }],
  }), { code: 'INVALID_SYNTHETIC_PLM_MANIFEST' })
})

test('browser accepts only explicit loopback origins and limits mutations to login and review tables', () => {
  const endpoints = {
    plm: localOrigin('http://127.0.0.1:39001'),
    web: localOrigin('http://127.0.0.1:39002'),
    api: localOrigin('http://127.0.0.1:39003'),
  }
  for (const value of ['https://example.invalid', 'http://127.0.0.1:39001/api', 'http://127.0.0.1:39001/?anything=true']) {
    assert.throws(() => localOrigin(value), { code: 'LOCAL_HTTP_ORIGIN_REQUIRED' })
  }
  const check = (path, method, origin = endpoints.api) => allowBrowserRequest(new URL(path, origin), method, endpoints)
  assert.equal(check('/api/multitable/view', 'GET'), true)
  assert.equal(check('/api/v1/auth/login', 'POST', endpoints.plm), true)
  assert.equal(check('/login', 'POST', endpoints.plm), false)
  assert.equal(check('/api/auth/login', 'POST', endpoints.web), true)
  assert.equal(check('/api/multitable/business-assistant/follow-up-drafts', 'POST'), true)
  assert.equal(check('/api/multitable/business-assistant/follow-up-drafts/synthetic/commit', 'POST'), true)
  const purchase = '/api/multitable/business-assistant/purchase-query'
  for (const origin of [endpoints.api, endpoints.web]) assert.equal(check(purchase, 'POST', origin), true)
  assert.equal(check(purchase, 'POST', endpoints.plm), false)
  assert.equal(check(purchase, 'POST', 'http://192.0.2.1:39001'), false)
  for (const suffix of ['/', '?other=1', '/commit', '-other']) assert.equal(check(purchase + suffix, 'POST'), false)
  for (const verb of ['PUT', 'PATCH', 'DELETE']) assert.equal(check(purchase, verb), false)
  for (const action of ['interpret', 'stock-preparation-interpret', 'purchase-query']) {
    assert.equal(check('/api/multitable/sheets/synthetic/business-assistant/' + action, 'POST'), false)
  }
  assert.equal(check('/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run', 'POST'), false)
  assert.equal(check('/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/apply', 'POST'), false)
  assert.equal(check('/api/multitable/records/synthetic', 'PATCH'), false)
  assert.equal(check('/api/multitable/view', 'GET', 'http://192.0.2.1:39001'), false)
})


test('purchase edit permits one exact save from the newly created table and originating frame', () => {
  const endpoints = { api: 'http://127.0.0.1:39003', web: 'http://127.0.0.1:39002', plm: 'http://127.0.0.1:39001' }
  const frame = {}
  const id = '11111111-1111-4111-8111-111111111111'
  const table = { sheetId: 'sheet_' + id, viewId: 'view_' + id }
  const item = { id, version: 1 }
  const permit = purchaseEditPermit(frame, endpoints, table, item)
  const url = endpoints.web + permit.path
  const undated = { viewId: table.viewId, version: 1, status: '跟进中', owner: 'Synthetic purchaser',
    note: '核对到货日期\n等待供应商答复' }
  const body = { ...undated, dueDate: '2025-02-28' }
  const req = { frame: () => frame, method: () => 'PATCH', url: () => url, postDataJSON: () => body }
  assert.equal(allowBrowserRequest(new URL(url), 'PATCH', endpoints), false)
  for (const invalid of [
    { frame: () => ({}) }, { method: () => 'POST' }, { url: () => endpoints.plm + permit.path },
    { url: () => url + '?viewId=other' }, { url: () => url.replace('sheet_', 'sheet_other') },
    { url: () => url.slice(0, -1) + '2' }, { postDataJSON: () => { throw new Error('malformed') } },
    ...[{ viewId: 'other' }, { version: 2 }, { status: '已完成' }, { note: 'other' }, { owner: 'other' },
      { dueDate: null }, { dueDate: '2025-03-01' }, { extra: 'field' },
    ].map(change => ({ postDataJSON: () => ({ ...body, ...change }) })),
    { postDataJSON: () => undated },
  ]) assert.equal(permit.consume({ ...req, ...invalid }), false)
  assert.equal(permit.consume(req), true)
  assert.equal(permit.consume(req), false)
  for (const [target, row] of [
    [{ ...table, sheetId: 'sheet_original' }, item], [{ ...table, viewId: 'unverified' }, item],
    [table, { ...item, version: 2 }], [table, { ...item, id: '../other' }],
  ]) assert.throws(() => purchaseEditPermit(frame, endpoints, target, row), { code: 'PURCHASE_EDIT_SCOPE_REQUIRED' })
})

test('the declared SQL fixture pins both source relationships through the production expansion digest', async () => {
  const tenantId = 'synthetic-tenant'
  const runKey = '0123456789abcdef'
  const projectNo = `QIAN-SYN-${runKey}`
  const { target } = deriveTargetBinding({ tenantId, objectId: 'plm_stock_preparation_sandbox_synthetic' })
  const plm = {
    rootItemId: 'synthetic-root', drawingNumber: 'QIAN-SYNTHETIC-BOLT', afterBaselineId: 'B',
    positions: ['left', 'right'].map(name => ({ childId: 'same-part', lineId: `line-${name}`, lineConfig: `config-${name}` })),
  }
  const args = { plm, projectNo, runKey, target, database: 'qian_g4_0123456789abcdef' }
  const first = await makeSyntheticPull(args)
  const retry = await makeSyntheticPull(args)
  assert.match(first.sourceContentDigest, /^[0-9a-f]{32}$/)
  assert.equal(first.sourceContentDigest, retry.sourceContentDigest)
  assert.equal(Object.keys(first.sourceRows).length, 7)
  assert.equal(first.action.source.readPlan.bomDetail.relationshipIdField, 'LineId')
  assert.equal(first.action.source.readPlan.bomDetail.relationshipConfigField, 'LineConfig')
  const [left, right] = plm.positions
  const shifted = await makeSyntheticPull({ ...args, plm: { ...plm, positions: [{ ...left, lineId: 'moved-left' }, right] } })
  assert.notEqual(shifted.sourceContentDigest, first.sourceContentDigest)
  await assert.rejects(makeSyntheticPull({ ...args, plm: { ...plm, positions: [left, { ...right, lineConfig: left.lineConfig }] } }),
    { message: 'SYNTHETIC_EXPANSION_INVALID' })
})
