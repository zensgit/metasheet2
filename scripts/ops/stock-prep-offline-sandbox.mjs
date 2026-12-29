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
      WHERE schemaname='public' AND has_table_privilege(quote_ident(tablename), 'SELECT')
      AND NOT has_table_privilege(quote_ident(tablename), 'INSERT,UPDATE,DELETE,TRUNCATE')`)
    check(permissions.rows[0].n === 7, 'SOURCE_GRANTS')
    const found = await db.query('SELECT 1 FROM dn_pdm_pathexattrinfo WHERE filecode=$1', [spec.projectNo])
    check(found.rowCount === 1, 'SOURCE_PROJECT')
  })
}

async function main(command) {
  const spec = scenario(process.env)
  const dir = process.env.OFFLINE_DIR
  check(dir === '/instance', 'DIR_INVALID')
  if (command === 'config') await configure(spec, dir)
  else if (command === 'seed') await seed(spec, dir)
  else throw new CheckFailed('COMMAND_INVALID')
  console.log('sandbox', command, 'ok')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(error => {
    console.error('sandbox', error instanceof CheckFailed ? error.message : 'FAILED')
    process.exitCode = 1
  })
}
