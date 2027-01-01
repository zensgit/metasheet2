#!/usr/bin/env node
// Runs from /app in the isolated backend image. Config and credentials stay outside the bundle.
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const plugin = resolve('plugins/plugin-integration-core')
const require = createRequire(resolve('packages/core-backend/package.json'))
const { deriveTargetBinding } = await import(pathToFileURL(resolve('scripts/ops/stock-preparation-derive-target-binding.mjs')))
const { PLM_STOCK_PREPARATION_ACTION_ID: actionId } = require(join(plugin, 'lib/stock-preparation-table-actions.cjs'))

class CheckFailed extends Error {}
function check(ok, code) {
  if (!ok) throw new CheckFailed(code)
}

export function scenario(env) {
  const id = env.OFFLINE_CASE
  check(id === 'alpha' || id === 'beta', 'CASE_INVALID')
  const tenantId = env.OFFLINE_TENANT ?? 'default'
  check(tenantId === 'default', 'TENANT_INVALID')
  const api = env.OFFLINE_API ?? 'http://127.0.0.1:8900/api'
  check(api === 'http://127.0.0.1:8900/api', 'API_INVALID')
  const projectNo = id === 'alpha' ? 'SYN-PROJ-0001' : 'SYN-PROJ-0002'
  const objectId = 'plm_stock_preparation_sandbox_' + id
  return {
    api, tenantId, projectNo, objectId, packId: 'offline-' + id,
    sourceId: 'offline-source-' + id, systemId: 'offline-system-' + id,
    database: 'offline_plm_' + id, reader: 'offline_reader_' + id,
    extensionFieldIds: ['ext_offlineCode', 'ext_offlineMaterial'],
  }
}

export async function configure(spec, dir) {
  const { target, extensionFieldIds } = deriveTargetBinding(spec)
  const pack = {
    packId: spec.packId, packVersion: 1, targetObjectId: spec.objectId,
    extensionFields: extensionFieldIds.map((id, i) => ({
      id, label: ['合成图号', '合成材质'][i], type: 'string', ownership: 'plm_system',
    })),
  }
  const mapping = {
    packId: spec.packId, mappingId: spec.packId, mappingVersion: 1,
    mappings: extensionFieldIds.map((target, i) => ({ sourceColumn: ['identityno', 'material'][i], target })),
  }
  const source = { kind: 'data-source:sql-readonly', externalSystemId: spec.systemId }
  const actions = [{ actionId, source, target, extensionFieldIds }]
  const save = (name, text) => writeFile(join(dir, name), text, { flag: 'wx', mode: 0o600 })
  await save('source.password', randomBytes(32).toString('hex'))
  await save('packs.json', JSON.stringify({ [spec.packId]: pack }))
  await save('mapping.json', JSON.stringify(mapping))
  await save('sandbox.env', [
    'STOCK_PREP_SANDBOX_MODE=true',
    'STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS=' + spec.objectId,
    'INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH=/instance/packs.json',
    'INTEGRATION_CORE_STOCK_PREPARATION_EXT_FIELD_MAPPING_PATH=/instance/mapping.json',
    'INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON=' + JSON.stringify(actions),
    '',
  ].join('\n'))
}

export function sourceConfig(url) {
  const db = new URL(url)
  check(db.protocol === 'postgresql:' && db.hostname === 'postgres' && db.port === '5432'
    && db.pathname === '/metasheet' && db.username === 'metasheet' && db.password, 'DB_INVALID')
  return { host: 'postgres', port: 5432, user: 'metasheet', database: 'metasheet',
    password: decodeURIComponent(db.password), ssl: false, connectionTimeoutMillis: 5000 }
}

async function withDb(config, run) {
  const db = new (require('pg').Client)(config)
  await db.connect()
  try { return await run(db) } finally { await db.end() }
}

export async function prepareSource(db, { database, reader }, password) {
  check(/^[0-9a-f]{64}$/.test(password), 'SOURCE_PASSWORD_INVALID')
  const existing = await db.query(`SELECT 1 FROM pg_database WHERE datname = $1
    UNION ALL SELECT 1 FROM pg_roles WHERE rolname = $2`, [database, reader])
  check(existing.rowCount === 0, 'SOURCE_OCCUPIED')
  // CREATE without IF NOT EXISTS is intentional. The stock fixtures contain DROP/DELETE.
  await db.query(`CREATE DATABASE ${database} TEMPLATE template0`)
  await db.query(`CREATE ROLE ${reader} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${password}'`)
  await db.query(`ALTER ROLE ${reader} SET default_transaction_read_only = on`)
  await db.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`)
  await db.query(`GRANT CONNECT ON DATABASE ${database} TO ${reader}`)
}

async function seed(spec, dir) {
  const config = sourceConfig(process.env.DATABASE_URL)
  const password = await readFile(join(dir, 'source.password'), 'utf8')
  await withDb(config, db => prepareSource(db, spec, password))
  const source = { ...config, database: spec.database }
  await withDb(source, async db => {
    await db.query('BEGIN')
    const fixture = join(plugin, 'fixtures/stock-preparation-synthetic-sql-source')
    for (const file of ['01-schema.sql', '02-seed-pull-1.sql', '04-optional-duplicate-expanded-key.sql']) {
      // Include one conflict pair so the acceptance driver must actually reconcile and confirm.
      const sql = await readFile(join(fixture, file), 'utf8')
      await db.query(sql.replaceAll('SYN-PROJ-0001', spec.projectNo))
    }
    await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
    await db.query(`GRANT USAGE ON SCHEMA public TO ${spec.reader}`)
    await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${spec.reader}`)
    await db.query('COMMIT')
  })
  await withDb({ ...source, user: spec.reader, password }, async db => {
    const permissions = await db.query(`SELECT count(*)::int AS n FROM pg_tables
      WHERE schemaname='public' AND has_table_privilege(quote_ident(schemaname) || '.' || quote_ident(tablename), 'SELECT')
      AND NOT has_table_privilege(quote_ident(schemaname) || '.' || quote_ident(tablename), 'INSERT,UPDATE,DELETE,TRUNCATE')`)
    check(permissions.rows[0].n === 7, 'SOURCE_GRANTS')
    const found = await db.query('SELECT 1 FROM dn_pdm_pathexattrinfo WHERE filecode=$1', [spec.projectNo])
    check(found.rowCount === 1, 'SOURCE_PROJECT')
  })
}

const bootstrap = await import(pathToFileURL(resolve('scripts/ops/stock-prep-acceptance-bootstrap.mjs')))
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template } = require(join(plugin, 'lib/stock-preparation-templates.cjs'))
const { deriveProjectSheetObjectId } = require(join(plugin, 'lib/stock-preparation-project-targets.cjs'))

async function fields(db, spec, objectId, extended) {
  const { target } = deriveTargetBinding({ ...spec, objectId, extensionFieldIds: extended ? spec.extensionFieldIds : [] })
  const result = await db.query('SELECT id,type,property FROM meta_fields WHERE sheet_id=$1', [target.sheetId])
  const byId = new Map(result.rows.map(row => [row.id, row]))
  check(byId.size === (extended ? 38 : 36), 'FIELDS_COUNT_' + byId.size)
  for (const field of template.fields) {
    const row = byId.get(target.fieldIdMap[field.id])
    const stamp = row?.property?.stockPreparation
    check(row?.type === field.type && stamp?.ownership === field.ownership
      && stamp.required === (field.required === true), 'FIELDS_BASE')
  }
  if (extended) {
    for (const key of spec.extensionFieldIds) {
      const row = byId.get(target.fieldIdMap[key])
      const stamp = row?.property?.stockPreparation
      check(row?.type === 'string' && stamp?.ownership === 'plm_system' && stamp.packId === spec.packId, 'FIELDS_EXT')
    }
  }
  console.log('bindings', byId.size)
  return target
}

const steps = ['preflight', 'managed-tables', 'customer-pack', 'source-wiring', 'confirmation-queue',
  'acceptance-dry-run', 'acceptance-apply', 'acceptance-idempotent']

function stepOK(step, name) {
  if (step?.status === 'OK') return
  const detail = step?.reason?.match(/http=\d+ code=[A-Z0-9_]+/)?.[0] || 'UNMET'
  throw new CheckFailed('STEPS_' + name + ' ' + detail)
}

function checkPull(report) {
  check(report.acceptanceDryRun?.counts?.add === 9 && report.criterion1?.verdict === 'PASS'
    && report.criterion1.targetRowCount === 9 && report.criterion1.mappedExtNonEmptyFieldIds.length === 2, 'APPLY')
  check(report.criterion2?.verdict === 'PASS' && report.criterion2.counts.skip === 9, 'REPLAY')
}

export function validateReport(report) {
  for (const [i, name] of steps.entries()) {
    stepOK(report.steps[i], name)
    check(report.steps[i].id === name, 'STEPS_ORDER')
  }
  check(report.summary.pass && report.summary.okCount === 8 && !report.summary.skipCount
    && !report.summary.failCount && report.steps.length === 8, 'STEPS')
  check(report.confirmationQueue?.confirmedCount === 1 && report.confirmationQueue.pendingAfter === 0, 'CONFIRM')
  checkPull(report)
}

// Fixtures 02 + 04. A part can occur under two parents, or twice under one
// parent after the reviewed split. Preserve both distinctions when checking totals.
function expectedQuantities(projectNo) {
  const { makeIdempotencyKey } = require(join(plugin, 'lib/stock-preparation-bom-expansion.cjs')).__internals
  const { duplicateResolvedKey, stableFingerprint } = require(join(plugin, 'lib/stock-preparation-conflict-planner.cjs')).__internals
  const key = (...path) => makeIdempotencyKey(projectNo, path.at(-1), path.at(-2), path)
  const a = 'SYN-PART-ROOT-A', b = 'SYN-PART-SUB-B', c = 'SYN-PART-SUB-C'
  const d = 'SYN-PART-LEAF-D', e = 'SYN-PART-LEAF-E', f = 'SYN-PART-LEAF-F'
  const pair = key(a, b, e)
  const split = line => duplicateResolvedKey(pair, stableFingerprint(pair), 'sortLine', line)
  return new Map([
    [key(a), 2], [key(a, b), 6], [key(a, c), 2],
    [key(a, b, d), 24], [key(a, b, f), 30], [key(a, c, d), 4], [key(a, c, e), 12],
    [split(30), 6], [split(40), 12],
  ])
}

export function validateRows(spec, ids, rows) {
  const expected = expectedQuantities(spec.projectNo)
  check(expected.size === 9 && rows.length === 9, 'ROWS_SHAPE')
  for (const row of rows) {
    check(row[ids.projectNo] === spec.projectNo && row[ids.active] === true && row[ids.idempotencyKey]
      && row[ids.componentCode] && row[ids.material]
      && row[ids.ext_offlineCode] === row[ids.componentCode]
      && row[ids.ext_offlineMaterial] === row[ids.material], 'ROWS_VALUES')
    const key = row[ids.idempotencyKey]
    check(expected.has(key) && expected.get(key) === row[ids.totalQuantity], 'ROWS_QUANTITY')
    expected.delete(key)
  }
}

async function readback(db, spec, target) {
  const result = await db.query('SELECT data FROM meta_records WHERE sheet_id=$1', [target.sheetId])
  validateRows(spec, target.fieldIdMap, result.rows.map(row => row.data))
  console.log('verified_rows', result.rowCount)
}

async function verify(db, ctx, spec) {
  // The packaged driver checks readiness before its own ensure step. On an empty install
  // provision the sandbox and ledger, then install the customer pack before running it in full.
  stepOK(await bootstrap.runManagedTablesStep(ctx), 'MANAGED')
  check(ctx.target.targetObjectId === spec.objectId, 'WRONG_SANDBOX')
  await fields(db, spec, spec.objectId, false)
  stepOK(await bootstrap.runCustomerPackStep(ctx), 'PACK')
  const target = await fields(db, spec, spec.objectId, true)
  const result = await bootstrap.runBootstrap({ env: ctx.env, fetchImpl: ctx.fetchImpl })
  validateReport(result.report)
  check(result.exitCode === 0, 'BOOTSTRAP')
  await readback(db, spec, target)
  console.log('bootstrap_ok=8 skipped=0 confirmed=1 replay_changes=0')
}

async function project(db, ctx, spec, login, readOnly) {
  const endpoint = '/integration/stock-preparation/projects/' + spec.projectNo + '/target'
  async function request(method, role, expected) {
    const config = { ...ctx.config, token: await login(role) }
    const res = await bootstrap.apiRequest(config, method, endpoint, {
      body: method === 'POST' ? {} : undefined, accept: [expected], fetchImpl: ctx.fetchImpl,
    })
    check(res.httpOk && res.envelopeOk, 'PROJECT_' + method + '_' + res.status + '_' + res.errorCode)
    return res.data
  }
  const objectId = deriveProjectSheetObjectId(spec.tenantId, spec.projectNo)
  if (readOnly) await readback(db, spec, await fields(db, spec, spec.objectId, true))
  else await request('POST', 'puller', 201)
  const target = await fields(db, spec, objectId, true)
  if (!readOnly) {
    ctx.target = { targetObjectId: objectId, humanExtensionFieldIds: [] }
    ctx.projectId = deriveTargetBinding(spec).projectId
    stepOK(await bootstrap.runConfirmationQueueStep(ctx), 'PROJECT_CONFIRM')
    stepOK(await bootstrap.runAcceptanceDryRunStep(ctx), 'PROJECT_DRY')
    stepOK(await bootstrap.runAcceptanceApplyStep(ctx), 'PROJECT_APPLY')
    stepOK(await bootstrap.runAcceptanceIdempotentStep(ctx), 'PROJECT_REPLAY')
    checkPull(ctx.report)
  }
  const item = await request('GET', 'manager', 200)
  check(item.status === 'active' && item.sheetId === target.sheetId && item.rowCount === 9, 'PROJECT_STATE')
  await readback(db, spec, target)
}

function reviewedPair(data) {
  const pair = data?.evidence?.plan?.duplicateExpandedKeyResolution
  const [selection] = pair?.resolvedPolicies || []
  if (data?.canApply === true && data.counts?.add === 9 && data.counts.manual_confirm === 0
    && pair?.resolvedPolicy === 'keep_multiple_rows' && pair.resolvedGroupCount === 1 && pair.resolvedRowCount === 2
    && pair.tableScopeResolvedGroupCount === 1 && pair.heldGroupCount === 0 && pair.heldRowCount === 0
    && selection?.policy === 'keep_multiple_rows' && selection.discriminator === 'sortLine'
    && selection.rowCount === 2 && selection.scope === 'table_scope') return selection.fingerprint
}

// The packaged bootstrap confirms the queue decision, while apply additionally
// requires review of the recomputed plan. Accept only our exact synthetic pair.
// Preserve the server's token check, and never accept a manual hold.
export function rehearsalClient(spec, send = fetch) {
  const endpoint = new URL(spec.api + '/integration/table-actions/' + actionId + '/')
  let reviewed
  return async (url, init) => {
    const target = new URL(url)
    check(target.origin === endpoint.origin, 'LOCAL_ONLY')
    const request = { ...init, redirect: 'error' }
    if (target.pathname === endpoint.pathname + 'apply') {
      const body = JSON.parse(init.body)
      const token = reviewed
      reviewed = undefined
      check(token && body.confirm?.dryRunToken === token && body.parameters?.projectNo === spec.projectNo, 'REVIEW_REQUIRED')
      body.confirm.acceptDuplicateResolution = true
      request.body = JSON.stringify(body)
    }
    const response = await send(url, request)
    if (target.pathname === endpoint.pathname + 'dry-run') {
      reviewed = undefined
      if (!response.ok) return response
      const preview = await response.clone().json()
      const fingerprint = reviewedPair(preview.data)
      if (!fingerprint || JSON.parse(init.body).parameters.projectNo !== spec.projectNo) return response
      // A ledger confirmation is tied to the pre-write sheet. Pin the same, reviewed
      // split to this sandbox table only, then get a fresh preview and a NEW token.
      const policy = new URL('conflict-policies', endpoint)
      policy.searchParams.set('projectNo', spec.projectNo)
      const saved = await send(policy.href, {
        ...request, method: 'PUT', body: JSON.stringify({
          conflictType: 'duplicate_expanded_key', policies: [{ fingerprint, policy: 'keep_multiple_rows' }],
        }),
      })
      check(saved.ok && (await saved.json()).ok === true, 'POLICY_SAVE')
      const fresh = await send(url, request)
      const { data } = await fresh.clone().json()
      check(fresh.ok && reviewedPair(data) === fingerprint, 'POLICY_RECHECK')
      reviewed = data.dryRunToken
      return fresh
    }
    return response
  }
}

async function business(command, spec, dir) {
  check(process.env.MS_ACCEPT_HELD_PLAN !== '1', 'HELD_OVERRIDE')
  const { login } = await import('./stock-prep-offline-users.mjs')
  const env = {
    MS_API: spec.api, MS_TENANT_ID: spec.tenantId, MS_PROJECT_NO: spec.projectNo,
    MS_PACK_ID: spec.packId, MS_DATA_SOURCE_ID: spec.sourceId, MS_EXTERNAL_SYSTEM_ID: spec.systemId,
    MS_DS_HOST: 'postgres', MS_DS_PORT: '5432', MS_DS_DATABASE: spec.database, MS_DS_USER: spec.reader,
    MS_DS_PASSWORD: await readFile(join(dir, 'source.password'), 'utf8'), MS_DS_TYPE: 'postgresql',
    MS_TOKEN: command === 'recheck' ? await login('manager') : await login('admin'),
  }
  const ctx = {
    env, config: bootstrap.readEnvConfig(env), report: {}, leakGuardValues: new Set(), mappedFieldIds: [],
    fetchImpl: rehearsalClient(spec),
  }
  await withDb(sourceConfig(process.env.DATABASE_URL), db => command === 'verify'
    ? verify(db, ctx, spec)
    : project(db, ctx, spec, login, command === 'recheck'))
}

async function main(command) {
  const spec = scenario(process.env)
  const dir = process.env.OFFLINE_DIR
  check(dir === '/instance', 'DIR_INVALID')
  if (command === 'config') await configure(spec, dir)
  else if (command === 'seed') await seed(spec, dir)
  else if (['verify', 'project', 'recheck'].includes(command)) await business(command, spec, dir)
  else throw new CheckFailed('COMMAND_INVALID')
  console.log('sandbox', command, 'ok')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(error => {
    console.error('sandbox', error instanceof CheckFailed ? error.message : 'FAILED')
    process.exitCode = 1
  })
}
