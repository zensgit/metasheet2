import assert from 'node:assert/strict'
import test from 'node:test'
import { scenario } from './stock-prep-offline-sandbox.mjs'
import { projectTarget, runHuman } from './stock-prep-offline-human.mjs'

function fixture(variant = 'alpha') {
  const spec = scenario({ OFFLINE_CASE: variant })
  const { sheetId, fieldIdMap: ids } = projectTarget(spec)
  const fields = [
    { id: ids.notes, type: 'string', property: { stockPreparation: { ownership: 'human_preserved' } } },
    { id: ids.makeOrBuy, type: 'select', property: { stockPreparation: { ownership: 'human_preserved' } } },
  ]
  const records = [2, 2, 4, 6, 6, 12, 12, 24, 30].map((q, i) => ({
    id: 'r' + i, version: 1,
    data: {
      [ids.projectNo]: spec.projectNo, [ids.active]: true, [ids.idempotencyKey]: 'k' + i,
      [ids.componentSourceId]: i ? 'c' + i : 'SYN-PART-ROOT-A', [ids.totalQuantity]: q,
      [ids.componentCode]: 'code', [ids.ext_offlineCode]: 'code', [ids.material]: 'mat', [ids.ext_offlineMaterial]: 'mat',
    },
  })).reverse()
  const root = records.at(-1)
  const writes = []
  const state = { fields, records, root, writes, ids, canEdit: true }
  const ok = data => ({ status: 200, body: { ok: true, data: structuredClone(data) } })
  async function request(role, method, path, body) {
    if (method === 'PATCH') writes.push(role)
    if (role === 'reader') {
      if (state.allowReader && body) return ok({})
      return { status: 403, body: { ok: false, error: { code: 'FORBIDDEN' } } }
    }
    if (path.endsWith('/target')) return ok({ status: 'active', sheetId, rowCount: 9 })
    if (path.startsWith('/multitable/context?')) return ok({ sheet: { id: sheetId }, capabilities: { canEditRecord: state.canEdit } })
    if (path.startsWith('/multitable/fields?')) return ok({ fields })
    if (path.startsWith('/multitable/records?')) return ok({ records, hasMore: false })
    assert.equal(method, 'PATCH')
    if (path === '/multitable/fields/' + ids.makeOrBuy) {
      assert.equal(role, 'admin')
      Object.assign(fields[1], { property: body.property, options: body.property.options })
      return ok({ field: fields[1] })
    }
    assert.equal(path, '/multitable/records/r0')
    assert.equal(role, 'puller')
    assert.equal(body.sheetId, sheetId)
    assert.equal(body.expectedVersion, root.version)
    assert.deepEqual(Object.keys(body.data).sort(), [ids.notes, ids.makeOrBuy].sort())
    const record = { ...root, version: root.version + 1, data: { ...root.data, ...body.data } }
    if (!state.drop) Object.assign(root, record)
    return ok({ record })
  }
  return { ...state, state, run: mode => runHuman(mode, spec, request) }
}

for (const variant of ['alpha', 'beta']) {
  test(variant + ' writes only the root, verifies read-only and reverses a fresh edit after restore', async () => {
    const { run, writes, root, ids, fields } = fixture(variant)
    await run('seed')
    const seeded = structuredClone(root.data)
    assert.equal(seeded[ids.makeOrBuy], '外购')
    assert.ok(seeded[ids.notes])
    assert.equal(fields[1].property.stockPreparation.ownership, 'human_preserved')
    await run('verify')
    assert.deepEqual(writes, ['admin', 'reader', 'puller'])
    await run('rewrite')
    await run('verify')
    assert.deepEqual(writes.slice(3), ['reader', 'puller', 'puller'])
    assert.deepEqual(root.data, seeded)
    assert.equal(root.version, 4)
  })
}

test('fails closed on unsafe scope, dictionary, ownership, permissions or existing values', async () => {
  for (const alter of [
    f => { f.state.canEdit = false },
    f => { f.root.data[f.ids.notes] = 'existing' },
    f => { f.root.data[f.ids.projectNo] = 'other' },
    f => { f.fields[1].property.stockPreparation.ownership = 'plm_system' },
    f => { f.fields[1].property.options = [{ value: 'unknown' }] },
  ]) {
    const f = fixture()
    alter(f)
    await assert.rejects(f.run('seed'))
    assert.deepEqual(f.writes, [])
  }
})

test('fails if a denied edit succeeds, a successful edit disappears, or a restored value changed', async () => {
  const bad = fixture()
  bad.state.allowReader = true
  await assert.rejects(bad.run('seed'), /DENIAL/)
  const lost = fixture()
  lost.state.drop = true
  await assert.rejects(lost.run('seed'), /READBACK/)
  const restored = fixture()
  await restored.run('seed')
  restored.root.data[restored.ids.makeOrBuy] = '自制'
  await assert.rejects(restored.run('verify'), /CONTENT/)
  await assert.rejects(restored.run('rewrite'), /CONTENT/)
  await assert.rejects(restored.run('unknown'), /COMMAND/)
  assert.deepEqual(restored.writes, ['admin', 'reader', 'puller'])
})
