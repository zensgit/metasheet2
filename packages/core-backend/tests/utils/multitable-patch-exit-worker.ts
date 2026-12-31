// Synthetic editor in its own process. The parent verifies the exit point
// and inspects the committed data through a different PostgreSQL connection.
import assert from 'node:assert/strict'
import express from 'express'
import { Client } from 'pg'
import request from 'supertest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { univerMetaRouter } from '../../src/routes/univer-meta'

type Edit = {
  actor: string
  sheetId: string
  fieldId: string
  records: string[]
  path?: 'single' | 'grid' | 'partial'
  exitAt?: 'before-commit' | 'after-commit' | 'before-registration' | 'after-source' | 'before-ack' | 'after-response'
}

// Only the real writer transaction inserts an authored revision. Match its
// COMMIT on that very client, not a timer or an arbitrary pool connection.
function interruptWriter(exitAt: NonNullable<Edit['exitAt']>) {
  const original = Client.prototype.query
  const writers = new WeakSet<Client>()
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const options = args[0] as string | { text?: string }
    const sql = typeof options === 'string' ? options : options?.text ?? ''
    if (sql.includes('INSERT INTO meta_record_revisions')) writers.add(this)
    const commit = writers.has(this) && sql === 'COMMIT'
    if (commit && exitAt === 'before-commit') process.exit(86)
    if (exitAt === 'before-registration' && sql.startsWith('INSERT INTO meta_patch_formula_repairs')) process.exit(86)
    if (exitAt === 'after-source' && sql.startsWith('SELECT record_id FROM meta_links WHERE foreign_record_id')) process.exit(86)
    if (exitAt === 'before-ack' && sql.startsWith('DELETE FROM meta_patch_formula_edits')) process.exit(86)
    const result = Reflect.apply(original, this, args)
    if (commit && exitAt === 'after-commit') return Promise.resolve(result).then(() => process.exit(86))
    return result
  } as typeof original
}

async function edit({ actor, sheetId, fieldId, records, path, exitAt }: Edit) {
  if (!exitAt) assert.equal(records.length, 3)
  assert(records.length > 0)
  const found = await poolManager.get().query(
    'SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[]) AND version = 1',
    [sheetId, records],
  )
  assert.equal(found.rows.length, records.length)
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: actor, roles: ['member'], perms: ['multitable:read', 'multitable:write'] }
    next()
  })
  app.use('/api/multitable', univerMetaRouter())
  const client = request(app)
  if (exitAt) {
    interruptWriter(exitAt)
    if (path === 'single') {
      await client.patch('/api/multitable/records/' + records[0])
        .send({ sheetId, expectedVersion: 1, data: { [fieldId]: 3 } }).expect(200)
    } else {
      await client.post('/api/multitable/patch').send({
        sheetId, viewId: 'view_' + sheetId, partialSuccess: path === 'partial',
        changes: records.map((recordId, index) => ({ recordId, fieldId, value: 3 + index, expectedVersion: 1 })),
      }).expect(200)
    }
    if (exitAt === 'after-response') process.exit(86)
    throw new Error('Writer did not hit the requested interruption')
  }
  await client.patch('/api/multitable/records/' + records[0])
    .send({ sheetId, expectedVersion: 1, data: { [fieldId]: 3 } }).expect(200)
  for (const i of [1, 2]) {
    const response = await client.post('/api/multitable/patch').send({
      sheetId, viewId: 'view_' + sheetId, partialSuccess: i === 2,
      changes: [{ recordId: records[i], fieldId, value: 3 + i, expectedVersion: 1 }],
    }).expect(200)
    assert.equal(response.body.data.updated.length, 1)
    assert.equal(response.body.data.updated[0].recordId, records[i])
  }
}

assert(process.send && process.env.NODE_ENV === 'test' && process.env.DATABASE_URL)
process.once('message', (input: Edit) => {
  void edit(input).then(() => process.exit(0), () => process.exit(1))
})
process.once('disconnect', () => process.exit(1))
