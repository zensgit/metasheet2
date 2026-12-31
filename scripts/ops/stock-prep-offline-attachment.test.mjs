import assert from 'node:assert/strict'
import test from 'node:test'
import { checkAttachment } from './stock-prep-offline-attachment.mjs'
import { projectTarget } from './stock-prep-offline-human.mjs'
import { scenario } from './stock-prep-offline-sandbox.mjs'

const spec = scenario({ OFFLINE_CASE: 'alpha' })
const config = { project: spec.projectNo }
const target = {
  sheet_id: 'sheet', record_id: 'record', fields: Object.keys(projectTarget(spec).fieldIdMap).length, records: 9,
}
const id = 'att_00000000-0000-0000-0000-000000000001'
const bytes = Buffer.from('MetaSheet offline attachment\nSYN-PROJ-0001\n')
const row = { ...target, id, created_by: 'owner', field_id: null, original_name: 'offline-project.txt',
  mime_type: 'text/plain', size: String(bytes.length), storage_provider: 'local', storage_path: 'fixture' }

function fixture(options = {}) {
  let items = options.items ?? [row]
  const calls = []
  const query = async sql => {
    assert.match(sql, /^SELECT /)
    return { rows: sql.includes('integration_stock_prep_project_target') ? [options.target ?? target] : items }
  }
  const http = async (role, file, body) => {
    calls.push([role, file])
    if (body) {
      assert.equal(body.get('sheetId'), target.sheet_id)
      assert.equal(body.get('recordId'), target.record_id)
      assert.equal(body.has('fieldId'), false)
      assert.deepEqual(Buffer.from(await body.get('file').arrayBuffer()), bytes)
      items = [row]
      return Response.json({ ok: true, data: { attachment: { id: options.uploadId ?? id } } }, { status: 201 })
    }
    if (role === 'admin') return new Response(options.bytes ?? bytes, { status: options.status ?? 200 })
    return Response.json({ ok: false, error: { code: options.code ?? 'FORBIDDEN' } }, { status: options.denied ?? 403 })
  }
  return { calls, run: command => checkAttachment(command, config, 'owner', query, http) }
}

test('seed uploads one sheet and record attachment, then verifies both identities without further writes', async () => {
  const f = fixture({ items: [] })
  await f.run('seed')
  await f.run('verify')
  await f.run('seed')
  assert.deepEqual(f.calls, [['admin', null], ...Array(3).fill([['admin', id], ['reader', id]]).flat()])
})

test('verify never repairs missing, duplicate, misbound or foreign attachments', async () => {
  for (const items of [[], [row, row], ...[
    { sheet_id: 'other' }, { record_id: 'other' }, { created_by: 'other' }, { storage_path: '' }, { size: 0 },
  ].map(change => [{ ...row, ...change }])]) {
    const f = fixture({ items })
    await assert.rejects(f.run('verify'))
    assert.deepEqual(f.calls, [])
  }
  for (const fields of [35, 36, 37, 39]) {
    const f = fixture({ target: { ...target, fields } })
    await assert.rejects(f.run('seed'), /PROJECT/)
    assert.deepEqual(f.calls, [])
  }
  await assert.rejects(fixture({ target: { ...target, records: 8 } }).run('verify'), /PROJECT/)
  await assert.rejects(fixture({ items: [], uploadId: 'other' }).run('seed'), /UPLOAD/)
  await assert.rejects(fixture().run('other'), /COMMAND/)
})

test('download is byte-exact and the reader must be denied for the expected reason', async () => {
  await assert.rejects(fixture({ bytes: Buffer.from(bytes.toString().replace('0001', '0002')) }).run('verify'), /CONTENT/)
  await assert.rejects(fixture({ status: 404 }).run('verify'), /DOWNLOAD/)
  for (const changed of [{ denied: 200 }, { denied: 401 }, { denied: 404 }, { code: 'OTHER' }]) {
    await assert.rejects(fixture(changed).run('verify'), /READER/)
  }
})
