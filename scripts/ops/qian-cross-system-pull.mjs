#!/usr/bin/env node

import { isDeepStrictEqual } from 'node:util'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { deriveTargetBinding, stableMetaId } from './stock-preparation-derive-target-binding.mjs'
import { positionKey } from './qian-stock-review-config-check.mjs'
import {
  QianAcceptanceError,
  isMain,
  localDatabase,
  readArgs,
  readPrivateJson,
  receiptBoundary,
  requireCheck,
  writerRecordId,
} from './qian-cross-system-fixture.mjs'
import { inCleanChild, isolatedWorkerFlag, runCleanChild } from './qian-cross-system-environment.mjs'

const require = createRequire(import.meta.url)
const backendRequire = createRequire(new URL('../../packages/core-backend/package.json', import.meta.url))
const { sheetWriteScopeKey } = require('../../plugins/plugin-integration-core/lib/stock-preparation-project-write-lock.cjs')
const { deriveProjectSheetObjectId } = require('../../plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs')
const actionPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1'

function validatePullInput(stock) {
  const runKey = /^base_qian_g4_([0-9a-f]{16})$/.exec(stock?.baseId)?.[1]
  requireCheck(stock?.version === 1 && stock.synthetic === true && stock.receiptBoundary === receiptBoundary
    && runKey && stock.projectNo === `QIAN-SYN-${runKey}` && stock.drawingNumber === 'QIAN-SYNTHETIC-BOLT'
    && typeof stock.tenantId === 'string' && stock.tenantId.length > 0
    && !stock.writerEvidence, 'SYNTHETIC_PULL_MANIFEST_REQUIRED')
  const db = localDatabase(stock.runtime?.DATABASE_URL)
  const { source } = stock
  const operator = stock.accounts?.operator
  requireCheck(source?.database === db.database && source?.schema === `qian_g4_source_${runKey}`
    && source.username === `qian_g4_read_${runKey}` && /^[0-9a-f]{48}$/.test(source.password)
    && source.externalSystemId === `qian-g4-system-${runKey}` && source.dataSourceId === `qian-g4-data-source-${runKey}`
    && operator?.login === `qian-g4-operator-${runKey}@example.invalid`
    && /^[A-Za-z0-9_-]{32}$/.test(operator.password), 'SYNTHETIC_SOURCE_SCOPE_REQUIRED')
  const projectObject = deriveProjectSheetObjectId(stock.tenantId, stock.projectNo)
  const { projectId, target } = deriveTargetBinding({ tenantId: stock.tenantId, objectId: projectObject })
  const bindings = JSON.parse(stock.runtime.QIAN_STOCK_REVIEW_TARGETS)
  requireCheck(stock.sheetId === target.sheetId && stock.viewId === stableMetaId('view', projectId, projectObject, 'prep-fill')
    && stock.runtime.STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS === projectObject
    && Array.isArray(bindings) && bindings.length === 2 && Array.isArray(stock.positions)
    && stock.positions.length === 2 && new Set(stock.positions.map(position => position.destinationKey)).size === 2
    && ['left', 'right'].every(name => stock.positions.some(position => position?.name === name && !position.recordId))
    && bindings.every(binding => binding.tenantId === stock.tenantId && binding.projectNo === stock.projectNo
      && binding.sheetId === stock.sheetId && binding.viewId === stock.viewId
      && binding.externalSystemId === source.externalSystemId && /^[0-9a-f]{32}$/.test(binding.sourceContentDigest)
      && stock.positions.some(position => position.destinationKey === positionKey(binding.key, binding.sourceLineId, binding.sourceLineConfig))),
  'SYNTHETIC_PROJECT_SCOPE_REQUIRED')
  requireCheck(new Set(bindings.map(binding => binding.sourceContentDigest)).size === 1, 'SYNTHETIC_SOURCE_DIGEST_REQUIRED')
  return { runKey, source, operator, projectId, target, bindings, db, scopeKey: sheetWriteScopeKey(stock.sheetId) }
}

async function request(origin, path, body, token, status, code) {
  const response = await fetch(origin + path, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  const json = await response.json().catch(() => null)
  if (response.status !== status || (json?.ok !== true && json?.success !== true)) {
    const error = new QianAcceptanceError(code)
    error.status = response.status
    // Closed syntax, and only as a diagnostic category. Never forward a message, URL or body.
    const serverCode = json?.error?.code
    if (typeof serverCode === 'string' && /^[A-Z][A-Z_0-9]{2,60}$/.test(serverCode)) error.serverCode = serverCode
    throw error
  }
  return json.data
}

async function verifyNewScope(q, stock, fixture) {
  const { rows } = await q(`SELECT t.sheet_id FROM integration_stock_prep_project_target t
    JOIN plugin_multitable_object_registry p ON p.sheet_id=t.sheet_id AND p.object_id=t.object_id
    JOIN meta_sheets s ON s.id=t.sheet_id JOIN meta_bases b ON b.id=s.base_id
    JOIN users u ON u.id=b.owner_id
    JOIN users puller ON puller.id=$6 AND puller.email=$7 AND puller.is_active
    JOIN user_orgs membership ON membership.user_id=puller.id AND membership.org_id=t.tenant_id AND membership.is_active
    WHERE t.tenant_id=$1 AND t.project_no=$2 AND t.sheet_id=$3 AND t.object_id=$4
      AND p.project_id=$5 AND p.plugin_name='plugin-integration-core'
      AND t.status='active' AND t.pilot_enabled_at IS NOT NULL AND b.id=$8 AND u.email=$9
      AND NOT EXISTS (SELECT 1 FROM meta_records WHERE sheet_id=t.sheet_id)
      AND NOT EXISTS (SELECT 1 FROM integration_stock_prep_refresh_execution WHERE sheet_id=t.sheet_id)`,
  [stock.tenantId, stock.projectNo, stock.sheetId, fixture.target.objectId, fixture.projectId,
    `qian-g4-operator-${fixture.runKey}`, fixture.operator.login, stock.baseId, stock.accounts.purchaser.login])
  requireCheck(rows.length === 1, 'NEW_GOVERNED_STOCK_TARGET_REQUIRED')
}

async function previewAndApply(q, origin, token, stock, fixture, expectedWrites) {
  const parameters = { projectNo: stock.projectNo }
  const preview = await request(origin, actionPath + '/dry-run', { parameters }, token, 200, 'SYNTHETIC_DRY_RUN_FAILED')
  requireCheck(preview?.status === 'ready' && preview.canApply === true && typeof preview.dryRunToken === 'string'
    && preview.counts?.manual_confirm === 0 && preview.counts?.add === expectedWrites && preview.counts?.update === 0
    && preview.counts?.skip === 3 - expectedWrites && preview.counts?.inactive === 0, 'SYNTHETIC_DRY_RUN_PLAN_MISMATCH')
  const { rows: [state] } = await q(`SELECT last_computation_source_content_digest FROM integration_stock_prep_refresh_state
    WHERE tenant_id=$1 AND project_no=$2 AND sheet_id=$3`, [stock.tenantId, stock.projectNo, stock.sheetId])
  requireCheck(state?.last_computation_source_content_digest === fixture.bindings[0].sourceContentDigest, 'SYNTHETIC_SOURCE_DIGEST_MISMATCH')
  const applied = await request(origin, actionPath + '/apply', { parameters, confirm: { dryRunToken: preview.dryRunToken } },
    token, 200, 'SYNTHETIC_APPLY_FAILED')
  if (applied?.status !== 'succeeded' || applied.apply?.written !== expectedWrites) {
    const error = new QianAcceptanceError('SYNTHETIC_APPLY_RESULT_MISMATCH')
    const codes = applied?.apply?.errorCodes
    const counts = applied?.apply?.counts
    error.applyEvidence = {
      status: ['failed', 'partial', 'aborted', 'succeeded'].includes(applied?.status) ? applied.status : 'other',
      written: Number.isSafeInteger(applied?.apply?.written) ? applied.apply.written : null,
      errors: Array.isArray(codes) ? codes.filter(code => typeof code === 'string' && /^[a-z][a-z_0-9]{2,60}$/i.test(code)) : [],
      counts: Object.fromEntries(['created','updated','inactive','skipped','held','failed']
        .filter(key => Number.isSafeInteger(counts?.[key])).map(key => [key, counts[key]])),
    }
    throw error
  }
  requireCheck(applied.sourceContentDigest === fixture.bindings[0].sourceContentDigest, 'SYNTHETIC_APPLY_DIGEST_MISMATCH')
}

function expectedMachineKey(binding) {
  return JSON.stringify({
    projectNo: binding.projectNo, componentSourceId: binding.componentSourceId,
    parentSourceId: binding.parentSourceId, path: JSON.parse(binding.path), relationshipConfigs: [binding.sourceLineConfig],
  })
}

async function readWriterProof(q, stock, fixture, expectedExecutions, expectedWrites) {
  const { rows: executions } = await q(`SELECT id, status, lane, write_scope_key, fencing_epoch, generation,
    lease_id, lease_run_id, started_by, written, attempted_writes, intent_entry_count, bom_review_receipts
    FROM integration_stock_prep_refresh_execution WHERE tenant_id=$1 AND project_no=$2 AND sheet_id=$3
    ORDER BY fencing_epoch DESC`, [stock.tenantId, stock.projectNo, stock.sheetId])
  const [latest] = executions
  requireCheck(executions.length === expectedExecutions && latest?.status === 'succeeded' && latest.lane === 'small_apply'
    && latest.write_scope_key === fixture.scopeKey && latest.fencing_epoch > 0 && latest.generation > 0
    && latest.lease_id && latest.lease_run_id && latest.started_by === `qian-g4-operator-${fixture.runKey}`
    && latest.written === expectedWrites && latest.attempted_writes === expectedWrites
    && latest.intent_entry_count === expectedWrites && Object.keys(latest.bom_review_receipts ?? {}).length === 2,
  'WRITER_EXECUTION_RECEIPTS_REQUIRED')
  const { rows: records } = await q('SELECT id, version, data FROM meta_records WHERE sheet_id=$1 ORDER BY id', [stock.sheetId])
  requireCheck(records.length === 3 && records.every(row => writerRecordId.test(row.id)), 'WRITER_STOCK_ROWS_REQUIRED')
  const fields = fixture.target.fieldIdMap
  const positions = stock.positions.map(position => {
    const binding = fixture.bindings.find(row => position.destinationKey === positionKey(row.key, row.sourceLineId, row.sourceLineConfig))
    const receipt = latest.bom_review_receipts[binding.key]
    const record = records.find(row => row.id === receipt?.recordId)
    const data = record?.data
    requireCheck(record && receipt.externalSystemId === binding.externalSystemId && receipt.sourceContentDigest === binding.sourceContentDigest
      && receipt.sourceLineId === binding.sourceLineId && receipt.sourceLineConfig === binding.sourceLineConfig
      && receipt.idempotencyKey === expectedMachineKey(binding) && typeof receipt.runId === 'string' && receipt.runId
      && typeof receipt.writtenAt === 'string' && Number.isFinite(Date.parse(receipt.writtenAt))
      && data[fields.active] === true && data[fields.projectNo] === stock.projectNo
      && data[fields.componentCode] === stock.drawingNumber && data[fields.componentSourceId] === binding.componentSourceId
      && data[fields.parentSourceId] === binding.parentSourceId && data[fields.path] === binding.path
      && data[fields.sourceVersion] === binding.sourceVersion && data[fields.idempotencyKey] === receipt.idempotencyKey
      && data[fields.lastPlmRefreshRunId] === receipt.runId && data[fields.lastPlmRefreshAt] === receipt.writtenAt
      && data[fields.rawQuantity] === 3 && data[fields.totalQuantity] === 3,
    'WRITER_POSITION_RECEIPT_MISMATCH')
    return { ...position, recordId: record.id }
  })
  const writtenPositions = new Set(positions.map(position => position.recordId))
  requireCheck(writtenPositions.size === 2, 'WRITER_POSITION_RECEIPTS_NOT_DISTINCT')
  const rootRecord = records.find(row => !writtenPositions.has(row.id))
  const root = rootRecord?.data
  const binding = fixture.bindings[0]
  requireCheck(root?.[fields.componentSourceId] === binding.parentSourceId
    && !root[fields.parentSourceId] && root[fields.path] === JSON.stringify([binding.parentSourceId])
    && root[fields.active] === true && root[fields.projectNo] === stock.projectNo
    && root[fields.componentCode] === 'QIAN-SYNTHETIC-ROOT'
    && root[fields.rawQuantity] === 1 && root[fields.totalQuantity] === 1, 'WRITER_ROOT_ROW_MISMATCH')
  return { latest, positions, records, purchaseRootRecordId: rootRecord.id }
}

// Only after the real writer and zero-write retry have proved the three records.
// Add human cells and the restricted-reader ACL together. No machine cell or receipt is seeded.
export async function seedBrowserPurchaseFixture(q, stock, fixture, retry) {
  const { runKey, target, db } = fixture
  const { makeOrBuy, procurementReply, procurementDone, componentCode } = target.fieldIdMap
  const { sheetId } = stock
  const left = retry.positions.find(row => row.name === 'left')?.recordId
  const right = retry.positions.find(row => row.name === 'right')?.recordId
  const root = retry.purchaseRootRecordId
  requireCheck(stock.synthetic === true && stock.receiptBoundary === receiptBoundary
    && /^[0-9a-f]{16}$/.test(runKey) && stock.projectNo === `QIAN-SYN-${runKey}`
    && stock.baseId === `base_qian_g4_${runKey}` && sheetId === target.sheetId
    && /^qian_g4_[0-9a-f]{12,32}$/.test(db.database)
    && retry.positions.length === 2 && new Set([left, right, root]).size === 3
    && [left, right, root].every(id => writerRecordId.test(id) && retry.records.some(row => row.id === id))
    && retry.records.find(row => row.id === root).data[componentCode] === 'QIAN-SYNTHETIC-ROOT',
  'SYNTHETIC_PURCHASE_SCOPE_REQUIRED')

  await q('BEGIN')
  try {
    await q('SELECT pg_advisory_xact_lock($1)', [61739041])
    const { rows } = await q(`SELECT id, version, data FROM meta_records
      WHERE sheet_id=$1 AND current_database()=$2 ORDER BY id FOR UPDATE`, [sheetId, db.database])
    requireCheck(rows.length === 3 && isDeepStrictEqual(rows, retry.records)
      && rows.every(({ data }) => [makeOrBuy, procurementReply, procurementDone].every(id => data[id] == null || data[id] === '')),
    'SYNTHETIC_PURCHASE_ROWS_CHANGED')

    const initial = { stockPreparation: { ownership: 'human_preserved' } }
    const dictionary = {
      stockPreparation: { ...initial.stockPreparation, optionSource: { type: 'config_info', key: 'make_or_buy' } },
      options: [{ value: '外购' }, { value: '自制' }],
    }
    const updated = await q(`UPDATE meta_fields SET property=$3::jsonb
      WHERE sheet_id=$1 AND id=$2 AND type='select' AND property=$4::jsonb`,
    [sheetId, makeOrBuy, JSON.stringify(dictionary), JSON.stringify(initial)])
    requireCheck(updated.rowCount === 1, 'SYNTHETIC_PURCHASE_DICTIONARY_MISMATCH')
    for (const row of rows) {
      // Two purchased rows are unfinished. Dropping the previous "unanswered" condition would include the left one.
      const patch = { [makeOrBuy]: row.id === right ? '自制' : '外购', [procurementDone]: row.id === right }
      if (row.id !== root) patch[procurementReply] = row.id === left ? 'Synthetic left reply' : 'Synthetic right reply'
      const changed = await q(`UPDATE meta_records SET data=data || $4::jsonb, version=version+1
        WHERE sheet_id=$1 AND id=$2 AND version=$3 RETURNING data`,
      [sheetId, row.id, row.version, JSON.stringify(patch)])
      requireCheck(changed.rowCount === 1 && isDeepStrictEqual(changed.rows[0].data, { ...row.data, ...patch }),
        'SYNTHETIC_PURCHASE_ROW_MISMATCH')
    }
    const denied = await q(`INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level)
      VALUES ($1,$2,'user',$3,'none')`, [sheetId, right, `qian-g4-restricted-${runKey}`])
    requireCheck(denied.rowCount === 1, 'SYNTHETIC_BROWSER_ACL_SETUP_FAILED')
    await q('COMMIT')
  } catch (error) {
    await q('ROLLBACK').catch(() => {})
    throw error
  }
}

/** The data source and the external system that reads through it. `enter` notes the step under way and answers its name. */
export async function registerSource(origin, { source, db }, token, enter) {
  const created = await request(origin, '/api/data-sources', {
    id: source.dataSourceId, name: 'Synthetic Qian SQL source', type: 'postgresql',
    connection: { host: '127.0.0.1', port: db.port, database: source.database, ssl: false },
    credentials: { username: source.username, password: source.password },
    options: { readOnly: true, autoConnect: true },
  }, token, 201, enter('SYNTHETIC_DATA_SOURCE_SETUP_FAILED'))
  // A server in strict organization mode names the source itself: what follows uses the id of its answer.
  requireCheck(typeof created?.id === 'string' && created.id && created.options?.readOnly === true, 'SYNTHETIC_SQL_ADAPTER_NOT_CREATED')
  const stage = enter('SYNTHETIC_EXTERNAL_SYSTEM_SETUP_FAILED')
  const external = await request(origin, '/api/integration/external-systems', {
    id: source.externalSystemId, name: 'Synthetic Qian source', kind: 'data-source:sql-readonly',
    role: 'source', status: 'active', connectionId: created.id,
    config: { schema: source.schema },
  }, token, 201, stage)
  requireCheck(external?.id === source.externalSystemId && external.connectionId === created.id, stage)
}

async function main(argv) {
  let stage = 'INVALID_ARGUMENTS'
  let client
  try {
    const args = readArgs(argv, ['--metasheet-api-url', '--seed-manifest', '--output'])
    const origin = new URL(args.get('--metasheet-api-url'))
    requireCheck(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port
      && !origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash, 'LOCAL_HTTP_ORIGIN_REQUIRED')
    stage = 'SYNTHETIC_PULL_INPUT_FAILED'
    const stock = await readPrivateJson(args.get('--seed-manifest'))
    const fixture = validatePullInput(stock)
    const { Client } = backendRequire('pg')
    client = new Client(fixture.db)
    await client.connect()
    const q = (sql, params) => client.query(sql, params)
    await verifyNewScope(q, stock, fixture)
    const { operator, source } = fixture

    stage = 'SYNTHETIC_OPERATOR_LOGIN_FAILED'
    const session = await request(origin.origin, '/api/auth/login', { identifier: operator.login, password: operator.password },
      null, 200, stage)
    requireCheck(typeof session?.token === 'string' && session.token.length > 0
      && session.user?.id === `qian-g4-operator-${fixture.runKey}` && session.user?.tenantId === stock.tenantId, stage)
    const token = session.token

    await registerSource(origin.origin, fixture, token, name => (stage = name))

    stage = 'SYNTHETIC_FIRST_APPLY_FAILED'
    await previewAndApply(q, origin.origin, token, stock, fixture, 3)
    const first = await readWriterProof(q, stock, fixture, 1, 3)
    stage = 'SYNTHETIC_RETRY_APPLY_FAILED'
    await previewAndApply(q, origin.origin, token, stock, fixture, 0)
    const retry = await readWriterProof(q, stock, fixture, 2, 0)
    requireCheck(first.latest.id !== retry.latest.id && retry.latest.fencing_epoch > first.latest.fencing_epoch
      && retry.latest.lease_id !== first.latest.lease_id && retry.latest.generation > first.latest.generation
      && isDeepStrictEqual(first.latest.bom_review_receipts, retry.latest.bom_review_receipts)
      && isDeepStrictEqual(first.records, retry.records) && isDeepStrictEqual(first.positions, retry.positions),
    'WRITER_ZERO_WRITE_RETRY_MISMATCH')

    stage = 'SYNTHETIC_BROWSER_ACL_SETUP_FAILED'
    await seedBrowserPurchaseFixture(q, stock, fixture, retry)

    stage = 'SYNTHETIC_BROWSER_MANIFEST_WRITE_FAILED'
    const { purchaser, restricted } = stock.accounts
    const output = await open(args.get('--output'), 'wx', 0o600)
    try {
      await output.chmod(0o600)
      await output.writeFile(JSON.stringify({
        version: stock.version, synthetic: true, receiptBoundary, tenantId: stock.tenantId, projectNo: stock.projectNo,
        sheetId: stock.sheetId, viewId: stock.viewId, baseId: stock.baseId, drawingNumber: stock.drawingNumber,
        positions: retry.positions, purchaseRootRecordId: retry.purchaseRootRecordId, accounts: { purchaser, restricted },
        writerEvidence: { firstExecutionId: first.latest.id, retryExecutionId: retry.latest.id },
        runtime: { DATABASE_URL: stock.runtime.DATABASE_URL, QIAN_STOCK_REVIEW_TARGETS: stock.runtime.QIAN_STOCK_REVIEW_TARGETS },
      }, null, 2) + '\n')
    } finally {
      await output.close()
    }
    return { ok: true, counts: { writerRows: 3, writerPositions: 2, successfulApplies: 2,
      retryWrites: 0, stableReceipts: 2 }, receiptBoundary }
  } catch (error) {
    return { ok: false, code: error instanceof QianAcceptanceError ? error.code : stage,
      ...(Number.isInteger(error?.status) ? { httpStatus: error.status } : {}),
      ...(error instanceof QianAcceptanceError && error.serverCode ? { serverCode: error.serverCode } : {}),
      ...(error instanceof QianAcceptanceError && error.applyEvidence ? { applyEvidence: error.applyEvidence } : {}) }
  } finally {
    if (client) await client.end().catch(() => {})
  }
}

if (isMain(import.meta.url)) {
  const [entry, ...args] = process.argv.slice(2)
  if (entry !== isolatedWorkerFlag) {
    const status = runCleanChild(import.meta.url, process.argv.slice(2))
    if (status === null) process.stdout.write(JSON.stringify({ ok: false, code: 'ISOLATED_NODE_WORKER_FAILED' }) + '\n')
    process.exitCode = status ?? 1
  } else {
    const report = inCleanChild() ? await main(args) : { ok: false, code: 'WORKER_ENVIRONMENT_NOT_ISOLATED' }
    process.stdout.write(JSON.stringify(report) + '\n')
    process.exitCode = report.ok ? 0 : 1
  }
}
