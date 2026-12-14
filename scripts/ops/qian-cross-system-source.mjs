// The PDM-shaped rows come only from the current run's frozen PLM fixture manifest.
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  PLM_STOCK_PREPARATION_BOM_READ_PLAN: plan,
  expandPlmProjectBom,
} = require('../../plugins/plugin-integration-core/lib/stock-preparation-bom-expansion.cjs')
const {
  assertStockPreparationTargetReady,
  stockPreparationSourceContentDigest,
  __internals: { buildSourceContentRevision },
} = require('../../plugins/plugin-integration-core/lib/stock-preparation-table-actions.cjs')

export async function makeSyntheticPull({ plm, projectNo, runKey, target, database }) {
  if (!/^[0-9a-f]{16}$/.test(runKey)) throw new Error('INVALID_SOURCE_RUN_KEY')
  const root = plm.rootItemId
  const child = plm.positions[0].childId
  const version = plm.afterBaselineId
  const sourceRows = {
    DN_PDM_PathExAttrInfo: [{ FileCode: projectNo, Parent_OBJ_ID: 'synthetic-path' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'synthetic-path' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'synthetic-order', path_id: 'synthetic-path' }],
    DN_PDM_OrderDetailInfo: [{ order_id: 'synthetic-order', part_id: root, quantity: '1', sort_id: 1 }],
    DN_PDM_PartLibraryInfo: [
      { OBJ_ID: root, IdentityNo: 'QIAN-SYNTHETIC-ROOT', IdentityName: 'Synthetic root', Material: 'Synthetic', SysVer: version },
      { OBJ_ID: child, IdentityNo: plm.drawingNumber, IdentityName: 'Synthetic fastener', Material: 'Synthetic', SysVer: version },
    ],
    DN_PDM_BomHeadInfo: [{ part_id: root, bom_id: 'synthetic-bom', SysVer: version, bom_able: true }],
    DN_PDM_BomDetailsInfo: plm.positions.map((position, index) => ({
      bom_pid: 'synthetic-bom', part_id: child, Bom_ExAttr1: '3', sort_id: index + 1,
      LineId: position.lineId, LineConfig: position.lineConfig,
    })),
  }
  const source = {
    externalSystemId: `qian-g4-system-${runKey}`,
    dataSourceId: `qian-g4-data-source-${runKey}`,
    schema: `qian_g4_source_${runKey}`,
    database,
    username: `qian_g4_read_${runKey}`,
    password: randomBytes(24).toString('hex'),
  }
  const readPlan = { ...plan, bomDetail: { ...plan.bomDetail, relationshipIdField: 'LineId', relationshipConfigField: 'LineConfig' } }
  const action = {
    actionId: 'plm.stock-preparation.pull-bom.v1',
    target,
    source: { externalSystemId: source.externalSystemId, kind: 'data-source:sql-readonly', readPlan },
    rootSelection: { enabled: false },
  }
  // Pre-attest this closed fixture with the production expander. The actual HTTP preview
  // reads the persisted tables through the PostgreSQL adapter and must record the same digest.
  const expansion = await expandPlmProjectBom({
    projectNo, readPlan, rootSelection: action.rootSelection,
    sourceAdapter: {
      async read({ object, filters, limit, cursor }) {
        const matches = sourceRows[object].filter(row => Object.entries(filters ?? {}).every(([key, value]) => row[key] === value))
        const offset = cursor ? Number(cursor) : 0
        const records = matches.slice(offset, offset + limit).map(row => ({ ...row }))
        const done = offset + records.length >= matches.length
        return { records, done, nextCursor: done ? null : String(offset + records.length) }
      },
    },
  })
  if (expansion.status !== 'expanded' || expansion.rows.length !== 3 || expansion.rowErrors.length) {
    throw new Error('SYNTHETIC_EXPANSION_INVALID')
  }
  const sourceContentDigest = stockPreparationSourceContentDigest(buildSourceContentRevision({
    action: assertStockPreparationTargetReady(action), parameters: { projectNo }, expansion,
  }))
  return { action, source, sourceRows, sourceContentDigest }
}

export async function seedReadOnlySyntheticSource(q, source, sourceRows) {
  const { schema, username, password, database } = source
  if (!/^qian_g4_source_[0-9a-f]{16}$/.test(schema) || !/^qian_g4_read_[0-9a-f]{16}$/.test(username)
    || !/^qian_g4_[0-9a-f]{12,32}$/.test(database) || !/^[0-9a-f]{48}$/.test(password)) throw new Error('INVALID_SYNTHETIC_SOURCE_ROLE')
  // The cluster is disposable and owned by this run. No inherited domain grants or writable tables.
  await q("SET LOCAL log_min_error_statement TO 'panic'")
  await q(`CREATE ROLE ${username} LOGIN NOINHERIT PASSWORD '${password}'`)
  await q(`ALTER ROLE ${username} SET default_transaction_read_only = on`)
  await q(`CREATE SCHEMA ${schema}`)
  await q(`ALTER ROLE ${username} IN DATABASE ${database} SET search_path TO ${schema}`)
  for (const [table, rows] of Object.entries(sourceRows)) {
    const fields = Object.keys(rows[0])
    const fieldType = field => field === 'sort_id' ? 'integer' : field === 'bom_able' ? 'boolean' : 'text'
    await q(`CREATE TABLE ${schema}.${table} (${fields.map(field => `${field} ${fieldType(field)}`).join(', ')})`)
    for (const row of rows) {
      await q(`INSERT INTO ${schema}.${table} VALUES (${fields.map((_, index) => `$${index + 1}`).join(', ')})`,
        fields.map(field => row[field]))
    }
  }
  await q(`GRANT USAGE ON SCHEMA ${schema} TO ${username}`)
  await q(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${username}`)
  const { rows: [proof] } = await q(`SELECT
    count(*) FILTER (WHERE has_table_privilege($1,c.oid,'SELECT'))::int AS readable,
    bool_or(has_table_privilege($1,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')) AS writable,
    has_table_privilege($1,'public.meta_records','SELECT,INSERT,UPDATE,DELETE') AS core_records
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$2 AND c.relkind='r'`, [username, schema])
  if (proof.readable !== 7 || proof.writable !== false || proof.core_records !== false) {
    throw new Error('SYNTHETIC_SOURCE_GRANTS_INVALID')
  }
}
