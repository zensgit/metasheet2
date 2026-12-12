#!/usr/bin/env node

import { randomBytes, randomUUID } from 'node:crypto'
import { constants, realpathSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { checkReviewConfigs, positionKey } from './qian-stock-review-config-check.mjs'
import { deriveTargetBinding, stableMetaId } from './stock-preparation-derive-target-binding.mjs'
import { inCleanChild, isolatedWorkerFlag, runCleanChild } from './qian-cross-system-environment.mjs'
import { makeSyntheticPull, seedReadOnlySyntheticSource } from './qian-cross-system-source.mjs'

const require = createRequire(import.meta.url)
const backendRequire = createRequire(new URL('../../packages/core-backend/package.json', import.meta.url))

export const receiptBoundary = 'SYNTHETIC_SQL_SMALL_APPLY_WRITER_RECEIPTS'
export const writerRecordId = /^rec_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
export const writerExecutionId = /^exec_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

export class QianAcceptanceError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

export function requireCheck(condition, code) {
  if (!condition) throw new QianAcceptanceError(code)
}

export function isMain(url) {
  return Boolean(process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url)))
}

export function readArgs(argv, required) {
  const flags = new Map()
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = argv.slice(index, index + 2)
    requireCheck(required.includes(flag) && !flags.has(flag) && value && !value.startsWith('--'), 'INVALID_ARGUMENTS')
    flags.set(flag, value)
  }
  requireCheck(required.every(flag => flags.has(flag)), 'INVALID_ARGUMENTS')
  return flags
}

export async function readPrivateFile(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const file = await handle.stat()
    requireCheck(file.isFile() && (file.mode & 0o777) === 0o600 && file.size <= 1024 * 1024, 'PRIVATE_FILE_REQUIRED')
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

export async function readPrivateJson(path) {
  return JSON.parse(await readPrivateFile(path))
}

export function localDatabase(connectionString) {
  let url
  try {
    url = new URL(connectionString)
  } catch {
    throw new QianAcceptanceError('ISOLATED_DATABASE_REQUIRED')
  }
  requireCheck(
    ['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === '127.0.0.1'
      && url.username && url.port && !url.search && !url.hash
      && /^\/qian_g4_[0-9a-f]{12,32}$/.test(url.pathname),
    'ISOLATED_DATABASE_REQUIRED',
  )
  return {
    host: url.hostname,
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    // A function remains truthy even for a passwordless disposable cluster.
    // pg must never fall back to PGPASSWORD or the caller's pgpass file.
    password: () => decodeURIComponent(url.password),
    options: '-c search_path=public',
    client_encoding: 'UTF8',
    database: url.pathname.slice(1),
    ssl: false,
    connectionTimeoutMillis: 8000,
    query_timeout: 15_000,
    statement_timeout: 15_000,
    lock_timeout: 5000,
    application_name: 'qian_g4_synthetic_fixture',
  }
}

export function validatePlmManifest(manifest) {
  const positions = manifest?.positions
  requireCheck(
    manifest?.version === 1 && manifest.synthetic === true && manifest.drawingNumber === 'QIAN-SYNTHETIC-BOLT'
      && [manifest.tenant, manifest.org, manifest.rootItemId, manifest.beforeBaselineId, manifest.afterBaselineId]
        .every(value => typeof value === 'string' && value.length > 0)
      && manifest.beforeBaselineId !== manifest.afterBaselineId
      && Array.isArray(positions) && positions.length === 2
      && ['left', 'right'].every(name => positions.some(position => position?.name === name))
      && positions[0].lineId !== positions[1].lineId && positions[0].lineConfig !== positions[1].lineConfig
      && positions[0].childId === positions[1].childId && positions[0].childConfig === positions[1].childConfig
      && positions.every(({ reviewKey, lineId, lineConfig, childId, childConfig, destinationKey }) =>
        [reviewKey, lineId, lineConfig, childId, childConfig].every(value => typeof value === 'string' && value.length)
          && /^[0-9a-f]{32}$/.test(reviewKey) && positionKey(reviewKey, lineId, lineConfig) === destinationKey)
      && new Set(positions.map(position => position.destinationKey)).size === 2,
    'INVALID_SYNTHETIC_PLM_MANIFEST',
  )
  return manifest
}

function newUser(name, runKey, permissions) {
  return {
    id: `qian-g4-${name}-${runKey}`,
    login: `qian-g4-${name}-${runKey}@example.invalid`,
    password: randomBytes(24).toString('base64url'),
    permissions,
  }
}

async function makeFixtures(plm, connectionString, database) {
  const { deriveProjectSheetObjectId } = require('../../plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs')
  const runKey = randomBytes(8).toString('hex')
  const tenantId = plm.tenant
  const projectNo = `QIAN-SYN-${runKey}`
  const objectId = deriveProjectSheetObjectId(tenantId, projectNo)
  const { projectId, target } = deriveTargetBinding({ tenantId, objectId })
  const { sheetId } = target
  const viewId = stableMetaId('view', projectId, objectId, 'prep-fill')
  const baseId = `base_qian_g4_${runKey}`
  const { action, source, sourceRows, sourceContentDigest } = await makeSyntheticPull({ plm, projectNo, runKey, target, database })
  const sourceVersion = plm.afterBaselineId
  const accounts = {
    purchaser: newUser('purchaser', runKey, [
      'stock-prep:read', 'stock-prep:operate', 'multitable:read', 'multitable:write',
      'multitable:base:read', 'multitable:manage-schema', 'spreadsheet:read', 'spreadsheet:write',
    ]),
    restricted: newUser('restricted', runKey, [
      'stock-prep:read', 'stock-prep:operate', 'multitable:read', 'multitable:base:read', 'spreadsheet:read',
    ]),
    operator: newUser('operator', runKey, [
      'stock-prep:read', 'stock-prep:operate', 'stock-prep:pull',
      'integration:read', 'integration:write', 'data_sources:read', 'data_sources:write',
    ]),
  }
  const stockTargets = plm.positions.map(position => {
    return {
      key: position.reviewKey, tenantId, projectNo, sheetId, viewId,
      componentSourceId: position.childId, parentSourceId: plm.rootItemId,
      path: JSON.stringify([plm.rootItemId, position.childId]),
      sourceVersion, externalSystemId: source.externalSystemId, sourceContentDigest,
      sourceLineId: position.lineId, sourceLineConfig: position.lineConfig,
    }
  })
  const checked = checkReviewConfigs(plm.plmBindings, stockTargets)
  requireCheck(checked.ok && checked.counts.matched === 2, 'PLM_STOCK_BINDINGS_DO_NOT_MATCH')

  const manifest = {
    version: 1,
    synthetic: true,
    receiptBoundary,
    tenantId,
    projectNo,
    sheetId,
    viewId,
    baseId,
    drawingNumber: plm.drawingNumber,
    positions: plm.positions.map(({ name, destinationKey }) => ({ name, destinationKey })),
    source,
    accounts: Object.fromEntries(Object.entries(accounts).map(([name, { login, password }]) => [name, { login, password }])),
    runtime: {
      DATABASE_URL: connectionString,
      DB_SSL: 'false',
      NODE_ENV: 'production',
      SECRET_PROVIDER: 'env',
      JWT_SECRET: randomBytes(32).toString('hex'),
      ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      ENCRYPTION_SALT: randomBytes(24).toString('hex'),
      STOCK_PREP_SANDBOX_MODE: 'true',
      STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS: objectId,
      BUSINESS_ASSISTANT_ENABLED: 'true',
      STOCK_PREP_BOARD_ASSISTANT_ENABLED: 'true',
      MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED: 'true',
      MULTITABLE_AI_ENABLED: '0',
      RBAC_BYPASS: 'false',
      RBAC_OPTIONAL: '0',
      RBAC_TOKEN_TRUST: 'false',
      QIAN_STOCK_REVIEW_TARGETS: JSON.stringify(stockTargets),
      INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify([action]),
    },
  }
  return { manifest, accounts, projectId, objectId, target, sourceRows }
}

async function seedDatabase(q, { manifest, accounts, projectId, objectId, target, sourceRows }, bcrypt) {
  const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require('../../plugins/plugin-integration-core/lib/stock-preparation-templates.cjs')
  const { DEFAULT_CONTRACT_OPTION_SETS } = require('../../plugins/plugin-integration-core/lib/stock-preparation-option-sync.cjs')
  const { tenantId, projectNo, sheetId, viewId, baseId } = manifest
  await q('SELECT pg_advisory_xact_lock($1)', [61739041])
  const { rows: [database] } = await q(`
    SELECT current_database() AS name, EXISTS (
      SELECT 1 FROM users
      UNION ALL SELECT 1 FROM meta_bases WHERE id <> 'base_legacy'
      UNION ALL SELECT 1 FROM meta_sheets
      UNION ALL SELECT 1 FROM integration_stock_prep_project_target
      UNION ALL SELECT 1 FROM integration_stock_prep_refresh_execution
    ) AS occupied`)
  requireCheck(/^qian_g4_[0-9a-f]{12,32}$/.test(database?.name) && database.occupied === false, 'EMPTY_FIXTURE_DATABASE_REQUIRED')

  for (const [name, account] of Object.entries(accounts)) {
    await q(`INSERT INTO users
      (id,email,name,password_hash,role,permissions,is_active,is_admin,activation_status,local_password_set,must_change_password)
      VALUES ($1,$2,'Synthetic Qian reviewer',$3,'member',$4::jsonb,true,false,'activated',true,false)`,
    [account.id, account.login, await bcrypt.hash(account.password, 10), JSON.stringify(account.permissions)])
    await q('INSERT INTO user_orgs (user_id,org_id,is_active) VALUES ($1,$2,true)', [account.id, tenantId])
    await q('INSERT INTO user_roles (user_id,role_id) VALUES ($1,$2)',
      [account.id, name === 'operator' ? 'stock-prep_puller' : 'stock-prep_frontline'])
    if (name === 'operator') {
      const connectorRole = `${account.id}-connections`
      await q('INSERT INTO roles(id,name) VALUES ($1,$1)', [connectorRole])
      await q('INSERT INTO user_roles(user_id,role_id) VALUES ($1,$2)', [account.id, connectorRole])
      for (const permission of account.permissions.filter(code => /^(integration|data_sources):/.test(code))) {
        await q(`INSERT INTO permissions(code,name,description) VALUES ($1,$1,'Synthetic pull fixture')
          ON CONFLICT (code) DO NOTHING`, [permission])
        await q('INSERT INTO role_permissions(role_id,permission_code) VALUES ($1,$2)', [connectorRole, permission])
      }
      await q(`INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source)
        VALUES ($1,'integration',true,'platform_admin'),($1,'data_sources',true,'platform_admin')`, [account.id])
    }
    await q(`INSERT INTO user_namespace_admissions (user_id,namespace,enabled,source)
      VALUES ($1,'stock-prep',true,'platform_admin')`, [account.id])
  }

  await q("INSERT INTO meta_bases (id,name,owner_id) VALUES ($1,'Synthetic Qian review',$2)", [baseId, accounts.purchaser.id])
  await q(`INSERT INTO meta_sheets (id,name,base_id,row_level_read_permissions_enabled)
    VALUES ($1,'Synthetic project stock',$2,true)`, [sheetId, baseId])
  await q(`INSERT INTO plugin_multitable_object_registry (sheet_id,project_id,object_id,plugin_name)
    VALUES ($1,$2,$3,'plugin-integration-core')`, [sheetId, projectId, objectId])
  await q(`INSERT INTO integration_stock_prep_project_target
    (id,tenant_id,project_no,sheet_id,object_id,status,created_by,pilot_enabled_at,pilot_readiness_version)
    VALUES ($1,$2,$3,$4,$5,'active',$6,now(),1)`, [randomUUID(), tenantId, projectNo, sheetId, objectId, accounts.purchaser.id])

  const fields = target.fieldIdMap
  const hidden = ['active', 'idempotencyKey', 'componentSourceId', 'parentSourceId', 'path', 'sourceVersion',
    'lastPlmRefreshRunId', 'lastPlmRefreshAt'].map(name => fields[name])
  await q(`INSERT INTO meta_views (id,sheet_id,name,type,hidden_field_ids)
    VALUES ($1,$2,'Stock entry','grid',$3::jsonb)`, [viewId, sheetId, JSON.stringify(hidden)])
  for (const [index, field] of STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.entries()) {
    const options = field.optionSource?.type === 'contract' ? DEFAULT_CONTRACT_OPTION_SETS[field.optionSource.key] : undefined
    const property = { stockPreparation: { ownership: field.ownership }, ...(options ? { options } : {}) }
    await q(`INSERT INTO meta_fields (id,sheet_id,name,type,property,"order")
      VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
    [fields[field.id], sheetId, field.labelZh || field.label, field.type, JSON.stringify(property), index])
  }
  await seedReadOnlySyntheticSource(q, manifest.source, sourceRows)
}

export function fixtureMutationIdentity(stock, operation) {
  const runKey = /^base_qian_g4_([0-9a-f]{16})$/.exec(stock?.baseId)?.[1]
  requireCheck(stock?.version === 1 && stock.synthetic === true && stock.receiptBoundary === receiptBoundary
    && runKey && stock.projectNo === `QIAN-SYN-${runKey}`
    && typeof stock.tenantId === 'string' && stock.tenantId.length > 0
    && ['revoke-source', 'restore-source', 'replace-receipt'].includes(operation?.type)
    && ['left', 'right'].includes(operation?.positionName)
    && Array.isArray(stock.positions) && stock.positions.length === 2
    && new Set(stock.positions.map(row => row?.recordId)).size === 2
    && ['left', 'right'].every(name => stock.positions.some(row => row?.name === name
      && writerRecordId.test(row.recordId) && /^[0-9a-f]{32}$/.test(row.destinationKey)))
    && writerExecutionId.test(stock.writerEvidence?.firstExecutionId)
    && writerExecutionId.test(stock.writerEvidence?.retryExecutionId)
    && stock.writerEvidence.firstExecutionId !== stock.writerEvidence.retryExecutionId,
  'INVALID_FIXTURE_MUTATION')
  const { deriveProjectSheetObjectId } = require('../../plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs')
  const objectId = deriveProjectSheetObjectId(stock.tenantId, stock.projectNo)
  const { projectId, target } = deriveTargetBinding({ tenantId: stock.tenantId, objectId })
  requireCheck(stock.sheetId === target.sheetId && stock.viewId === stableMetaId('view', projectId, objectId, 'prep-fill')
    && stock.accounts?.purchaser?.login === `qian-g4-purchaser-${runKey}@example.invalid`, 'INVALID_FIXTURE_MUTATION')
  const position = stock.positions.find(row => row.name === operation.positionName)
  const bindings = JSON.parse(stock.runtime?.QIAN_STOCK_REVIEW_TARGETS || 'null')
  requireCheck(Array.isArray(bindings) && bindings.length === 2, 'INVALID_FIXTURE_MUTATION')
  const binding = bindings.find(row => positionKey(row.key, row.sourceLineId, row.sourceLineConfig) === position.destinationKey)
  requireCheck(binding?.sheetId === stock.sheetId
    && binding?.tenantId === stock.tenantId && binding?.projectNo === stock.projectNo, 'INVALID_FIXTURE_MUTATION')
  return { runKey, target, binding, position, purchaserId: `qian-g4-purchaser-${runKey}` }
}

// Harness-only changes in this run's owned synthetic database. No product API,
// source system or customer database is used to simulate revocation/new receipts.
export async function mutateSyntheticFixture(stock, operation) {
  const { runKey, target, binding, position, purchaserId } = fixtureMutationIdentity(stock, operation)
  const { Client } = backendRequire('pg')
  const client = new Client(localDatabase(stock.runtime?.DATABASE_URL))
  try {
    await client.connect()
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock($1)', [61739041])
    const { rows } = await client.query(`
      SELECT current_database() AS database, r.data FROM meta_records r
      JOIN meta_sheets s ON s.id=r.sheet_id JOIN meta_bases b ON b.id=s.base_id
      JOIN users u ON u.id=b.owner_id
      JOIN integration_stock_prep_project_target t ON t.sheet_id=s.id
      WHERE r.id=$1 AND s.id=$2 AND b.id=$3 AND u.id=$4 AND u.email=$5
        AND t.tenant_id=$6 AND t.project_no=$7 AND t.status='active'
      FOR UPDATE OF r`, [position.recordId, stock.sheetId, stock.baseId, purchaserId,
      stock.accounts.purchaser.login, stock.tenantId, stock.projectNo])
    requireCheck(rows.length === 1 && /^qian_g4_[0-9a-f]{12,32}$/.test(rows[0].database), 'OWNED_FIXTURE_REQUIRED')
    // A record ID is an opaque writer output. Re-prove both receipts, record machine cells and
    // fixture ownership before any negative-control mutation, even if the supplied ID looks valid.
    const { firstExecutionId, retryExecutionId } = stock.writerEvidence
    const { rows: executions } = await client.query(`SELECT id, written, bom_review_receipts
      FROM integration_stock_prep_refresh_execution
      WHERE tenant_id=$1 AND sheet_id=$2 AND project_no=$3 AND lane='small_apply' AND status='succeeded'
      ORDER BY fencing_epoch DESC LIMIT 3`, [stock.tenantId, stock.sheetId, stock.projectNo])
    const latest = executions[0]
    const receipt = latest?.bom_review_receipts?.[binding.key]
    const firstReceipt = executions[1]?.bom_review_receipts?.[binding.key]
    const cells = rows[0].data
    const field = target.fieldIdMap
    const machineKey = JSON.stringify({
      projectNo: binding.projectNo, componentSourceId: binding.componentSourceId, parentSourceId: binding.parentSourceId,
      path: JSON.parse(binding.path), relationshipConfigs: [binding.sourceLineConfig],
    })
    requireCheck(executions.length === 2 && latest.id === retryExecutionId && latest.written === 0
      && executions[1].id === firstExecutionId && executions[1].written === 3
      && receipt?.recordId === position.recordId && receipt.recordId === firstReceipt?.recordId
      && receipt.runId === firstReceipt?.runId && receipt.writtenAt === firstReceipt?.writtenAt
      && receipt.sourceContentDigest === binding.sourceContentDigest && receipt.externalSystemId === binding.externalSystemId
      && receipt.sourceLineId === binding.sourceLineId && receipt.sourceLineConfig === binding.sourceLineConfig
      && receipt.idempotencyKey === machineKey && cells[field.idempotencyKey] === machineKey
      && cells[field.active] === true && cells[field.projectNo] === binding.projectNo
      && cells[field.componentSourceId] === binding.componentSourceId && cells[field.parentSourceId] === binding.parentSourceId
      && cells[field.path] === binding.path && cells[field.sourceVersion] === binding.sourceVersion
      && cells[field.lastPlmRefreshRunId] === receipt.runId && cells[field.lastPlmRefreshAt] === receipt.writtenAt,
    'OWNED_FIXTURE_RECEIPT_REQUIRED')
    if (operation.type === 'revoke-source') {
      const result = await client.query(`INSERT INTO record_permissions
        (sheet_id,record_id,subject_type,subject_id,access_level)
        VALUES ($1,$2,'user',$3,'none') ON CONFLICT DO NOTHING`, [stock.sheetId, position.recordId, purchaserId])
      requireCheck(result.rowCount === 1, 'FIXTURE_ALREADY_REVOKED')
    } else if (operation.type === 'restore-source') {
      const result = await client.query(`DELETE FROM record_permissions
        WHERE sheet_id=$1 AND record_id=$2 AND subject_type='user' AND subject_id=$3 AND access_level='none'`,
      [stock.sheetId, position.recordId, purchaserId])
      requireCheck(result.rowCount === 1, 'FIXTURE_NOT_REVOKED')
    } else {
      const receipts = latest.bom_review_receipts
      const runId = `qian-g4-replacement-${runKey}`
      const writtenAt = new Date().toISOString()
      // Keep the first batch: a reader that accidentally selects the oldest
      // execution must fail the browser's old-table/new-preview assertions.
      const inserted = await client.query(`INSERT INTO integration_stock_prep_refresh_execution
        (id,tenant_id,sheet_id,project_no,write_scope_key,lane,lease_run_id,lease_id,fencing_epoch,generation,
         generation_token,token_revision,plan_digest,planned_counts,refresh_binding,status,started_by,finished_at,bom_review_receipts)
        SELECT $2,tenant_id,sheet_id,project_no,write_scope_key,lane,$3,$4,fencing_epoch+1,generation+1,
          'replacement-generation','replacement-revision','replacement-plan',planned_counts,refresh_binding,
          status,started_by,now(),$5::jsonb
        FROM integration_stock_prep_refresh_execution WHERE id=$1`,
      [retryExecutionId, `qian-g4-replacement-execution-${runKey}`, runId, randomUUID(),
        JSON.stringify({ ...receipts, [binding.key]: { ...receipt, runId, writtenAt } })])
      requireCheck(inserted.rowCount === 1, 'OWNED_FIXTURE_RECEIPT_REQUIRED')
      await client.query('UPDATE meta_records SET data=data || $2::jsonb,version=version+1 WHERE id=$1 AND sheet_id=$3',
        [position.recordId, JSON.stringify({ [target.fieldIdMap.lastPlmRefreshRunId]: runId,
          [target.fieldIdMap.lastPlmRefreshAt]: writtenAt }), stock.sheetId])
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    await client.end().catch(() => {})
  }
}

async function main(argv) {
  let stage = 'INVALID_ARGUMENTS'
  let output
  let client
  let outputPath
  let complete = false
  try {
    const flags = readArgs(argv, ['--pg-url-file', '--plm-manifest', '--output'])
    stage = 'READ_FIXTURE_INPUTS_FAILED'
    const connectionString = (await readPrivateFile(flags.get('--pg-url-file'))).trim()
    const pgConfig = localDatabase(connectionString)
    const plm = validatePlmManifest(await readPrivateJson(flags.get('--plm-manifest')))
    const fixture = await makeFixtures(plm, connectionString, pgConfig.database)

    stage = 'PRIVATE_OUTPUT_CREATE_FAILED'
    outputPath = flags.get('--output')
    output = await open(outputPath, 'wx', 0o600)
    await output.chmod(0o600)
    stage = 'DATABASE_CONNECTION_FAILED'
    const { Client } = backendRequire('pg')
    const bcrypt = backendRequire('bcryptjs')
    client = new Client(pgConfig)
    await client.connect()
    stage = 'DATABASE_SEED_FAILED'
    await client.query('BEGIN')
    await seedDatabase((sql, params) => client.query(sql, params), fixture, bcrypt)
    stage = 'PRIVATE_OUTPUT_WRITE_FAILED'
    await output.writeFile(JSON.stringify(fixture.manifest, null, 2) + '\n', 'utf8')
    await output.sync()
    stage = 'DATABASE_COMMIT_FAILED'
    await client.query('COMMIT')
    complete = true
    return { ok: true, counts: { accounts: 3, projectSheets: 1, sourceTables: 7, stockRows: 0, receipts: 0 }, receiptBoundary }
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {})
    return { ok: false, code: error instanceof QianAcceptanceError ? error.code : stage,
      ...(typeof error?.code === 'string' && /^[A-Z0-9]{5}$/.test(error.code) ? { sqlState: error.code } : {}) }
  } finally {
    if (client) await client.end().catch(() => {})
    if (output) {
      await output.close()
      if (!complete) await unlink(outputPath).catch(() => {})
    }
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
