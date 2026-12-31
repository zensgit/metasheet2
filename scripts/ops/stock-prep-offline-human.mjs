#!/usr/bin/env node
// Mounted beside the B3 scripts. All business reads and edits use authenticated HTTP.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { login, settings } from './stock-prep-offline-users.mjs'
import { scenario, validateRows } from './stock-prep-offline-sandbox.mjs'

const { deriveTargetBinding } = await import(pathToFileURL(resolve('scripts/ops/stock-preparation-derive-target-binding.mjs')))
const { deriveProjectSheetObjectId } = createRequire(import.meta.url)(
  resolve('plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs'),
)

export function projectTarget(spec) {
  const objectId = deriveProjectSheetObjectId(spec.tenantId, spec.projectNo)
  return deriveTargetBinding({ ...spec, objectId }).target
}

class Gate extends Error {}
function check(ok, code) {
  if (!ok) throw new Gate(code)
}

export async function runHuman(command, spec, request) {
  check(['seed', 'verify', 'rewrite'].includes(command), 'COMMAND')
  const { sheetId, fieldIdMap: ids } = projectTarget(spec)
  const query = '?sheetId=' + encodeURIComponent(sheetId)
  const endpoint = '/integration/stock-preparation/projects/' + spec.projectNo + '/target'
  const seeded = { [ids.notes]: '合成备料核验', [ids.makeOrBuy]: '外购' }
  const changed = { [ids.notes]: '合成恢复复核', [ids.makeOrBuy]: '自制' }

  async function api(role, path, step, payload) {
    const { status, body } = await request(role, payload ? 'PATCH' : 'GET', path, payload)
    if (role === 'reader') {
      check(status === 403 && body?.ok === false && body.error?.code === 'FORBIDDEN', 'DENIAL_' + step + '_' + status)
      return
    }
    check(status === 200 && body?.ok === true && body.data, step + '_' + status)
    return body.data
  }
  const project = await api('puller', endpoint, 'PROJECT')
  check(project.status === 'active' && project.sheetId === sheetId && project.rowCount === 9, 'PROJECT_SCOPE')
  await api('reader', endpoint, 'PROJECT')
  const context = await api('puller', '/multitable/context' + query, 'CONTEXT')
  check(context.sheet?.id === sheetId && context.capabilities?.canEditRecord === true, 'PERMISSION')

  async function readRoot() {
    const { records, hasMore } = await api('puller', '/multitable/records' + query, 'ROWS')
    check(hasMore === false && records.length === 9, 'COUNT')
    validateRows(spec, ids, records.map(row => row.data))
    // The first BOM component is stable even if the server changes record order.
    const roots = records.filter(row => row.data[ids.componentSourceId] === 'SYN-PART-ROOT-A')
    const [root] = roots
    check(roots.length === 1 && root.id && Number.isSafeInteger(root.version), 'ROOT')
    return root
  }
  let row = await readRoot()
  const equal = (record, data) => Object.keys(data).every(key => record.data[key] === data[key])
  if (command === 'seed') {
    check(Object.keys(seeded).every(key => row.data[key] == null || row.data[key] === ''), 'OCCUPIED')
  } else {
    check(equal(row, seeded), 'CONTENT')
  }

  async function humanFields() {
    const { fields } = await api('admin', '/multitable/fields' + query, 'FIELDS')
    const field = (id, type) => fields.find(f => f.id === id && f.type === type
      && f.property?.stockPreparation?.ownership === 'human_preserved')
    const choice = field(ids.makeOrBuy, 'select')
    check(choice && field(ids.notes, 'string'), 'OWNERSHIP')
    return choice
  }
  let choice = await humanFields()
  const options = [{ value: '自制' }, { value: '外购' }]
  const raw = choice.property.options
  // B3 has no customer dictionary. Configure only an empty, synthetic select column.
  if (command === 'seed' && (raw == null || (Array.isArray(raw) && !raw.length)) && !choice.options?.length) {
    await api('admin', '/multitable/fields/' + encodeURIComponent(ids.makeOrBuy), 'OPTIONS_PATCH', {
      property: { ...choice.property, options },
    })
    choice = await humanFields()
  }
  check(choice.options?.length === 2 && options.every(o => choice.options.some(item => item.value === o.value)), 'OPTIONS')
  if (command === 'verify') return

  const path = '/multitable/records/' + encodeURIComponent(row.id)
  async function edit(role, data) {
    const result = await api(role, path, 'EDIT', { sheetId, expectedVersion: row.version, data })
    const next = await readRoot()
    const version = row.version + (role === 'reader' ? 0 : 1)
    check(next.id === row.id && next.version === version, 'READBACK')
    if (role === 'reader') {
      check(Object.keys(data).every(key => next.data[key] === row.data[key]), 'DENIED_CHANGED')
    } else {
      check(result.record?.id === row.id && result.record.version === version && equal(next, data), 'WRITE_CONTENT')
    }
    row = next
  }
  const data = command === 'seed' ? seeded : changed
  await edit('reader', data)
  await edit('puller', data)
  // Prove a second edit on the restored copy, then put both original cells back through the same API.
  if (command === 'rewrite') await edit('puller', seeded)
}

async function main() {
  const { api } = settings()
  const spec = scenario(process.env)
  const tokens = new Map()
  await runHuman(process.argv[2], spec, async (role, method, path, body) => {
    if (!tokens.has(role)) tokens.set(role, await login(role))
    const res = await fetch(api + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: 'Bearer ' + tokens.get(role), 'x-tenant-id': spec.tenantId, 'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  })
  console.log('human_' + process.argv[2], 'OK')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('human_failed', error instanceof Gate ? error.message : 'REQUEST_OR_FIXTURE')
    process.exitCode = 1
  })
}
