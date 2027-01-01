#!/usr/bin/env node
// Synthetic B4 check. Bind through the upload route to an existing project row,
// without adding an attachment field or granting any new access.
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { getAccountId, login, settings } from './stock-prep-offline-users.mjs'

class Gate extends Error {}
function check(ok, code) {
  if (!ok) throw new Gate(code)
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function checkAttachment(command, config, owner, query, http) {
  check(['seed', 'verify'].includes(command), 'COMMAND')
  const { rows } = await query(`SELECT p.sheet_id,
    (SELECT count(*)::int FROM meta_fields WHERE sheet_id=p.sheet_id) AS fields,
    (SELECT count(*)::int FROM meta_records WHERE sheet_id=p.sheet_id) AS records,
    (SELECT id FROM meta_records WHERE sheet_id=p.sheet_id ORDER BY id COLLATE "C" LIMIT 1) AS record_id
    FROM integration_stock_prep_project_target p JOIN meta_sheets s ON s.id=p.sheet_id
    WHERE p.tenant_id='default' AND p.project_no=$1 AND p.status='active' AND s.deleted_at IS NULL`, [config.project])
  const target = rows[0]
  check(rows.length === 1 && target.record_id && target.fields === 38 && target.records === 9, 'PROJECT')
  const bytes = Buffer.from('MetaSheet offline attachment\n' + config.project + '\n')
  const name = 'offline-project.txt'
  const read = async () => (await query(`SELECT id,sheet_id,record_id,field_id,original_name,
    created_by,mime_type,size,storage_path,storage_provider
    FROM multitable_attachments WHERE deleted_at IS NULL LIMIT 2`)).rows
  let attachments = await read()
  if (command === 'seed' && attachments.length === 0) {
    const body = new FormData()
    body.set('sheetId', target.sheet_id)
    body.set('recordId', target.record_id)
    body.set('file', new Blob([bytes], { type: 'text/plain' }), name)
    const result = await http('admin', null, body)
    check(result.status === 201, 'UPLOAD_' + result.status)
    const response = await result.json()
    const uploaded = response?.data?.attachment?.id
    check(response?.ok === true && uploaded, 'UPLOAD_RESPONSE')
    attachments = await read()
    check(attachments[0]?.id === uploaded, 'UPLOAD_BINDING')
  }
  const row = attachments[0]
  check(attachments.length === 1 && /^att_[0-9a-f-]{36}$/.test(row.id)
    && row.sheet_id === target.sheet_id && row.record_id === target.record_id && row.field_id === null
    && row.created_by === owner && row.original_name === name && row.mime_type === 'text/plain'
    && Number(row.size) === bytes.length && row.storage_provider === 'local' && row.storage_path, 'BINDING')

  const download = await http('admin', row.id)
  check(download.status === 200, 'DOWNLOAD_' + download.status)
  check(digest(Buffer.from(await download.arrayBuffer())) === digest(bytes), 'CONTENT')
  const denied = await http('reader', row.id)
  check(denied.status === 403, 'READER_' + denied.status)
  const refusal = await denied.json()
  check(refusal?.ok === false && refusal.error?.code === 'FORBIDDEN', 'READER_REASON')
  return bytes.length
}

async function main(command) {
  const config = settings()
  const backend = createRequire('/app/packages/core-backend/package.json')
  const db = new (backend('pg').Client)({ connectionString: config.db, connectionTimeoutMillis: 10000 })
  const tokens = { admin: await login('admin'), reader: await login('reader') }
  const http = (role, id, body) => fetch(config.api + '/multitable/attachments' + (id ? '/' + id : ''), {
    method: body ? 'POST' : 'GET', body, redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { authorization: 'Bearer ' + tokens[role], 'x-tenant-id': 'default' },
  })
  await db.connect()
  try {
    const size = await checkAttachment(command, config, getAccountId('admin'), db.query.bind(db), http)
    console.log('offline-attachment', command, 'PASS attachments=1 bytes=' + size, 'sha256_match=true reader_denied=403')
  } finally {
    await db.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(error => {
    console.error('offline-attachment FAIL', error instanceof Gate ? error.message : 'UNEXPECTED')
    process.exitCode = 1
  })
}
