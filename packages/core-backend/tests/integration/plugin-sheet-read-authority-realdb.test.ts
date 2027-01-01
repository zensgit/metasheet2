import { createRequire } from 'node:module'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import type { EventBus } from '../../src/integration/events/event-bus'
import type { LoadedPlugin } from '../../src/core/plugin-loader'
import { MetaSheetServer } from '../../src/index'
import { poolManager } from '../../src/integration/db/connection-pool'
import { RecordService } from '../../src/multitable/record-service'
import { deriveCapabilities, type AccessInfo } from '../../src/multitable/sheet-capabilities'
import type { PluginContext } from '../../src/types/plugin'
import {
  RUN,
  cleanupFixtureRows,
  createBase,
  createField,
  createOwner,
  createRecord,
  createSheet,
  id,
  q,
  type OwnerOptions,
} from './multitable-webhook-scoping-fixtures'

const requireCjs = createRequire(import.meta.url)
const PLUGIN_LIB = path.resolve(__dirname, '../../../../plugins/plugin-integration-core/lib')
const plugin = (file: string) => requireCjs(path.join(PLUGIN_LIB, file))

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

// A DB-expected run (EXPECT_DB=1) must never skip-green.
const itIfExpectDb = process.env.EXPECT_DB === '1' ? test : test.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

type Row = Record<string, unknown>
type Refusal = { name: string; status?: number; code?: string; message: string; details?: unknown }
type Outcome = { rows: Row[] } | { refused: Refusal }

const NO_CODES: OwnerOptions = { permissions: [] }
const ADMIN: OwnerOptions = { permissions: [], role: 'admin', adminRoleRow: true }

let context: PluginContext
let seq = 0

const grant = (sheetId: string, userId: string) => q(
  `INSERT INTO spreadsheet_permissions (sheet_id, user_id, perm_code, subject_type, subject_id) VALUES ($1, $2, 'spreadsheet:read', 'user', $2)`,
  [sheetId, userId],
)
const hideField = (sheetId: string, fieldId: string, userId: string) => q(
  'INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,$3,$4,false,false)',
  [sheetId, fieldId, 'user', userId],
)

type SheetOptions = Parameters<typeof createSheet>[2]

async function world(label: string, { operator = NO_CODES, granted = true, sheet = {} }: { operator?: OwnerOptions; granted?: boolean; sheet?: SheetOptions } = {}) {
  const n = `${label}_${seq++}`
  const w = { n, baseId: id(`base_${n}`), sheetId: id(`sheet_${n}`), code: id(`fcode_${n}`), name: id(`fname_${n}`), operatorId: id(`op_${n}`) }
  await createOwner(w.operatorId, operator)
  await createBase(w.baseId)
  await createSheet(w.sheetId, w.baseId, sheet)
  await createField(w.code, w.sheetId, 'string', {}, 1)
  await createField(w.name, w.sheetId, 'string', {}, 2)
  await createRecord(id(`r1_${n}`), w.sheetId, { [w.code]: 'MAT-1', [w.name]: 'Bolt' })
  await createRecord(id(`r2_${n}`), w.sheetId, { [w.code]: 'MAT-2', [w.name]: 'Nut' })
  if (granted) await grant(w.sheetId, w.operatorId)
  return w
}
type World = Awaited<ReturnType<typeof world>>

const stagingSystem = (sheetId: string, fieldIdMap: Record<string, string>) => ({
  id: 'staging_rs', name: 'staging', kind: 'metasheet:staging', role: 'source',
  config: { objects: { items: { sheetId, fields: Object.keys(fieldIdMap), fieldIdMap } } },
})

async function read(w: World, { operatorId = w.operatorId, sheetId = w.sheetId, fieldIdMap = { code: w.code, name: w.name } }: { operatorId?: string; sheetId?: string; fieldIdMap?: Record<string, string> } = {}): Promise<Outcome> {
  const factory = plugin('adapters/metasheet-staging-source-adapter.cjs').createMetaSheetStagingSourceAdapterFactory({ context })
  try {
    const page = await factory({ system: stagingSystem(sheetId, fieldIdMap), operatorId }).read({ object: 'items', limit: 50 })
    return { rows: page.records }
  } catch (error) {
    const { name, status, code, message, details } = error as Refusal
    return { refused: { name, status, code, message, details } }
  }
}

function expectRefused(outcome: Outcome): void {
  expect(outcome).toMatchObject({ refused: { status: 403, code: 'FORBIDDEN', message: expect.stringContaining('Sheet unavailable') } })
}

const codes = (outcome: Outcome) => ('rows' in outcome ? outcome.rows.map((row) => row.code).sort() : outcome)

describeIfDatabase('integration plugin sheet reads (real DB)', () => {
  beforeAll(() => {
    const server = new MetaSheetServer({ port: 0, host: '127.0.0.1', pluginDirs: [] })
    const loaded: LoadedPlugin = {
      manifest: { name: 'plugin-integration-core', version: 'sheet-read-authority-realdb' },
      plugin: { activate: async () => {} },
      path: 'realdb://plugin-sheet-read-authority',
      loadedAt: new Date(),
    } as LoadedPlugin
    context = (server as unknown as { createPluginContext: (p: LoadedPlugin) => PluginContext }).createPluginContext(loaded)
  })
  afterEach(() => { vi.restoreAllMocks() })
  afterAll(async () => {
    await q(`DELETE FROM meta_record_revisions WHERE left(sheet_id, 4) = 'wsf_' AND right(sheet_id, $1) = $2`, [RUN.length, RUN]).catch(() => undefined)
    await cleanupFixtureRows()
  })

  describe('allowed', () => {
    test('two rows with physical and logical field names', async () => {
      const w = await world('granted')
      const outcome = await read(w)
      expect(codes(outcome)).toEqual(['MAT-1', 'MAT-2'])
      expect((outcome as { rows: Row[] }).rows[0]).toMatchObject({ name: expect.any(String), [w.code]: expect.any(String) })
    })

    test('administrator with no organisation row', async () => {
      const plain = await world('admin', { operator: ADMIN, granted: false })
      expect((await q('SELECT count(*)::int AS n FROM user_orgs WHERE user_id = $1', [plain.operatorId])).rows[0]).toEqual({ n: 0 })
      expect(codes(await read(plain))).toEqual(['MAT-1', 'MAT-2'])
      const restricted = await world('adminrow', { operator: ADMIN, granted: false, sheet: { rowLevelDeny: true } })
      expect(codes(await read(restricted))).toEqual(['MAT-1', 'MAT-2'])
    })
  })

  describe('refused', () => {
    test('same sheet before and after a membership change', async () => {
      const w = await world('nogrant', { granted: false })
      expectRefused(await read(w))
      await grant(w.sheetId, w.operatorId)
      expect(codes(await read(w))).toEqual(['MAT-1', 'MAT-2'])
    })

    test('single-column configuration for two accounts', async () => {
      for (const operator of [NO_CODES, ADMIN]) {
        const w = await world('hidden', { operator })
        await hideField(w.sheetId, w.name, w.operatorId)
        // Also when the config names only the other column.
        expectRefused(await read(w))
        expectRefused(await read(w, { fieldIdMap: { code: w.code } }))
      }
    })

    test('changing the row setting', async () => {
      const w = await world('rowswitch', { sheet: { rowLevelDeny: true } })
      expectRefused(await read(w))
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = false WHERE id = $1', [w.sheetId])
      expect(codes(await read(w))).toEqual(['MAT-1', 'MAT-2'])
    })

    test('row setting read failure', async () => {
      const w = await world('rowerror')
      const pool = poolManager.get()
      const real = pool.query.bind(pool) as (sql: string, params?: unknown[]) => Promise<unknown>
      let failed = 0
      vi.spyOn(pool, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
        if (/SELECT row_level_read_permissions_enabled AS enabled/.test(sql)) {
          failed += 1
          throw Object.assign(new Error('statement cancelled'), { code: '57014' })
        }
        return real(sql, params)
      }) as never)
      expectRefused(await read(w))
      expect(failed).toBeGreaterThan(0)
    })

    test('People sheet', async () => {
      for (const operator of [NO_CODES, ADMIN]) {
        expectRefused(await read(await world('people', { operator, sheet: { systemKind: 'people_directory' } })))
      }
    })

    test('an inactive account, one that waits for activation, one that must change its password, an unknown one', async () => {
      const accounts: Record<string, OwnerOptions> = {
        inactive: { ...ADMIN, isActive: false },
        pending: { ...NO_CODES, activationStatus: 'pending_activation' },
        password: { ...NO_CODES, mustChangePassword: true },
      }
      for (const [label, operator] of Object.entries(accounts)) expectRefused(await read(await world(label, { operator })))
      expectRefused(await read(await world('unknown'), { operatorId: id('nobody') }))
    })

    test('cross-sheet formula', async () => {
      const w = await world('taint')
      const foreign = await world('taintforeign', { granted: false })
      const link = id(`flink_${w.n}`)
      const lookup = id(`flookup_${w.n}`)
      const formula = id(`fformula_${w.n}`)
      expect(codes(await read(w))).toEqual(['MAT-1', 'MAT-2'])
      await createField(link, w.sheetId, 'link', { foreignSheetId: foreign.sheetId }, 3)
      await createField(lookup, w.sheetId, 'lookup', { linkFieldId: link, targetFieldId: foreign.name, foreignSheetId: foreign.sheetId }, 4)
      await createField(formula, w.sheetId, 'formula', { expression: `={${lookup}}` }, 5)
      await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,$4)', [w.sheetId, formula, lookup, w.sheetId])
      expectRefused(await read(w))
    })

    test('uniform sheet errors', async () => {
      const unreadable = await world('unreadable', { granted: false })
      const deleted = await world('deleted')
      await q('UPDATE meta_sheets SET deleted_at = now() WHERE id = $1', [deleted.sheetId])
      const answers = [
        await read(unreadable),
        await read(unreadable, { sheetId: id('no_such_sheet') }),
        await read(deleted),
      ]
      expectRefused(answers[0])
      expect(answers[1]).toEqual(answers[0])
      expect(answers[2]).toEqual(answers[0])
      expect(JSON.stringify(answers[0])).not.toContain(unreadable.sheetId)
    })
  })

  test('a column hidden by its definition: refused when the config names it, left out when it does not', async () => {
    const w = await world('definition', { operator: ADMIN })
    await q(`UPDATE meta_fields SET property = '{"hidden":true}'::jsonb WHERE id = $1`, [w.name])
    expectRefused(await read(w))
    const outcome = await read(w, { fieldIdMap: { code: w.code } })
    expect(codes(outcome)).toEqual(['MAT-1', 'MAT-2'])
    expect(JSON.stringify(outcome)).not.toMatch(/Bolt|Nut/)
  })

  test('a row restored after a column was deleted: the read goes on without that column, though the config names it', async () => {
    const w = await world('restored', { operator: ADMIN })
    const r1 = id(`r1_${w.n}`)
    const access: AccessInfo = { userId: w.operatorId, permissions: ['multitable:read', 'multitable:write'], isAdminRole: true }
    const records = new RecordService(
      poolManager.get() as unknown as ConstructorParameters<typeof RecordService>[0],
      { emit: () => undefined } as unknown as EventBus,
    )
    const step = { recordId: r1, actorId: w.operatorId, access, resolveSheetAccess: async () => ({ capabilities: deriveCapabilities(access.permissions, true) }) }
    await records.deleteRecord(step)
    // What deleting the column does to the sheet: the definition goes, and the key of every row that is there.
    await q('DELETE FROM meta_fields WHERE id = $1', [w.name])
    await q('UPDATE meta_records SET data = data - $1 WHERE sheet_id = $2', [w.name, w.sheetId])
    expect(codes(await read(w))).toEqual(['MAT-2'])
    await records.restoreRecord(step)
    expect((await q('SELECT data FROM meta_records WHERE id = $1', [r1])).rows).toEqual([{ data: { [w.code]: 'MAT-1', [w.name]: 'Bolt' } }])

    const outcome = await read(w)
    expect(codes(outcome)).toEqual(['MAT-1', 'MAT-2'])
    expect(JSON.stringify(outcome)).not.toMatch(/Bolt|Nut/)
  })

  describe('pipeline, dry run and live run through the plugin routes', () => {
    /** The plugin's own routes over the real runner and adapters; the pipeline belongs to an administrator. */
    async function pipelineWorld(label: string) {
      const w = await world(label, { granted: false })
      const target = await world(`${label}t`, { operator: ADMIN, granted: false })
      await q('DELETE FROM meta_records WHERE sheet_id = $1', [target.sheetId])
      const runs: Array<Record<string, unknown>> = []
      const scope = { tenantId: 'tenant_rs', workspaceId: null, status: 'active' }
      const systems: Record<string, Record<string, unknown>> = {
        source: { ...scope, ...stagingSystem(w.sheetId, { code: w.code, name: w.name }), id: 'source' },
        target: {
          ...scope, id: 'target', name: 'own sheet', kind: 'metasheet:multitable', role: 'target',
          config: { objects: { items: { sheetId: target.sheetId, keyFields: ['code'], fieldDetails: [{ id: 'code' }, { id: 'name' }], fieldIdMap: { code: target.code, name: target.name } } } },
        },
      }
      const pipeline = {
        ...scope, id: 'pipe_rs', name: 'sheet to sheet', mode: 'full', createdBy: target.operatorId, projectId: null,
        sourceSystemId: 'source', sourceObject: 'items', targetSystemId: 'target', targetObject: 'items',
        idempotencyKeyFields: ['code'], options: { batchSize: 50 },
        fieldMappings: [{ sourceField: 'code', targetField: 'code' }, { sourceField: 'name', targetField: 'name' }],
      }
      const pipelineRegistry = {
        async getPipeline() { return pipeline },
        async listPipelines() { return [] },
        async listPipelineRuns() { return [] },
        async upsertPipeline() { return pipeline },
        async createPipelineRun(input: Record<string, unknown>) { const run = { ...input, id: `run_${runs.length + 1}` }; runs.push(run); return run },
        async updatePipelineRun(input: Record<string, unknown>) { return Object.assign(runs.find((run) => run.id === input.id)!, input) },
      }
      const load = async (input: { id: string }) => systems[input.id]
      const adapterRegistry = plugin('contracts.cjs').createAdapterRegistry()
        .registerAdapter('metasheet:staging', plugin('adapters/metasheet-staging-source-adapter.cjs').createMetaSheetStagingSourceAdapterFactory({ context }))
        .registerAdapter('metasheet:multitable', plugin('adapters/metasheet-multitable-target-adapter.cjs').createMetaSheetMultitableTargetAdapterFactory({ context }))
      const externalSystemRegistry = { getExternalSystem: load, getExternalSystemForAdapter: load, async upsertExternalSystem() {}, async deleteExternalSystem() {}, async listExternalSystems() { return [] } }
      const deadLetterStore = { async listDeadLetters() { return [] }, async createDeadLetter(letter: unknown) { return letter } }
      const pipelineRunner = plugin('pipeline-runner.cjs').createPipelineRunner({
        pipelineRegistry, externalSystemRegistry, adapterRegistry, deadLetterStore,
        watermarkStore: { async getWatermark() { return null }, async setWatermark() {}, async advanceWatermark() {} },
        runLogger: plugin('run-log.cjs').createRunLogger({ pipelineRegistry }),
      })
      const inert = (names: string[]) => Object.fromEntries(names.map((name) => [name, async () => { throw new Error(`${name} is not part of this suite`) }]))
      const tokens = new Map<string, unknown>()
      const storage = {
        async get(key: string) { return tokens.get(key) ?? null },
        async set(key: string, value: unknown) { tokens.set(key, value) },
        async delete(key: string) { tokens.delete(key) },
        async consume(key: string) { const value = tokens.get(key) ?? null; tokens.delete(key); return value },
      }
      type Handler = (req: unknown, res: unknown) => Promise<unknown>
      const routes = new Map<string, Handler>()
      plugin('http-routes.cjs').registerIntegrationRoutes({
        context: { ...context, storage, api: { ...context.api, http: { addRoute(method: string, route: string, handler: Handler) { routes.set(`${method} ${route}`, handler) } } }, config: {} },
        services: {
          externalSystemRegistry, adapterRegistry, pipelineRegistry, pipelineRunner, deadLetterStore,
          stagingInstaller: inert(['installStaging', 'listStagingDescriptors']),
          templateRegistry: inert(['upsertTemplate', 'getTemplate', 'listTemplates', 'deleteTemplate', 'instantiateTemplate']),
          readSourceConfigStore: inert(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
          readSourceCompositionConfigStore: inert(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
          bridgeAgentChecklistStore: inert(['saveVersion', 'approve', 'retire', 'getForApply']),
        },
        logger: { info() {}, warn() {}, error() {} },
      })
      const send = async (action: 'run' | 'dry-run' | 'external-write/dry-run') => {
        const res = {
          statusCode: 200, body: undefined as any,
          status(code: number) { this.statusCode = code; return this },
          json(body: unknown) { this.body = body; return this },
        }
        await routes.get(`POST /api/integration/pipelines/:id/${action}`)!({
          user: { id: w.operatorId, tenantId: 'tenant_rs', permissions: ['integration:write'] },
          params: { id: pipeline.id }, query: {},
          body: { tenantId: 'tenant_rs', ...(action === 'external-write/dry-run' ? {} : { mode: 'full', operatorId: target.operatorId }) },
        }, res)
        return res
      }
      const targetRows = async () => (await q('SELECT data FROM meta_records WHERE sheet_id = $1', [target.sheetId])).rows.map((row) => (row as { data: Row }).data[target.code]).sort()
      return { w, target, tokens, runs, send, targetRows }
    }

    test('preview, matching target row and new row', async () => {
      const p = await pipelineWorld('e2e')
      for (const action of ['dry-run', 'run'] as const) {
        const res = await p.send(action)
        expect({ action, status: res.statusCode, cause: res.body?.error?.details?.cause })
          .toEqual({ action, status: 422, cause: expect.stringContaining('Sheet unavailable') })
        expect(p.runs.at(-1)).toMatchObject({ status: 'failed', rowsRead: 0 })
      }
      expect(await p.targetRows()).toEqual([])

      await grant(p.w.sheetId, p.w.operatorId)
      const dry = await p.send('dry-run')
      expect({ status: dry.statusCode, read: dry.body?.data?.metrics?.rowsRead }).toEqual({ status: 200, read: 2 })
      expect(await p.targetRows()).toEqual([])
      const rowId = id(`existing_${p.w.n}`)
      await createRecord(rowId, p.target.sheetId, { [p.target.code]: 'MAT-1', [p.target.name]: 'Original' })
      const existing = async () => (await q('SELECT data FROM meta_records WHERE id = $1', [rowId])).rows[0]
      expect((await p.send('run')).statusCode).toBe(422)
      expect(p.runs.at(-1)).toMatchObject({ status: 'failed', rowsRead: 2, rowsWritten: 0 })
      expect(await p.targetRows()).toEqual(['MAT-1'])
      expect(await existing()).toMatchObject({ data: { [p.target.name]: 'Original' } })
      await grant(p.target.sheetId, p.w.operatorId)
      const live = await p.send('run')
      expect({ status: live.statusCode, written: live.body?.data?.metrics?.rowsWritten }).toEqual({ status: 202, written: 2 })
      expect(await existing()).toMatchObject({ data: { [p.target.name]: 'Bolt' } })
      expect(await p.targetRows()).toEqual(['MAT-1', 'MAT-2'])
    })

    test('preview and keyed run with a spare target column', async () => {
      const { w, target, send, targetRows } = await pipelineWorld('spare')
      for (const sheetId of [w.sheetId, target.sheetId]) await grant(sheetId, w.operatorId)
      const spare = id(`fspare_${w.n}`)
      await createField(spare, target.sheetId, 'string', {}, 3)
      await hideField(target.sheetId, spare, w.operatorId)
      await createRecord(id(`t1_${w.n}`), target.sheetId, { [target.code]: 'MAT-1', [target.name]: 'Original' })
      const preview = await send('external-write/dry-run')
      expect(preview.statusCode).toBe(200)
      expect(preview.body?.data?.counts).toMatchObject({ add: 1, update: 1 })
      expect((await send('run')).statusCode).toBe(202)
      expect(await targetRows()).toEqual(['MAT-1', 'MAT-2'])
      await hideField(target.sheetId, target.code, w.operatorId)
      expect((await send('external-write/dry-run')).statusCode).toBe(403)
      expect((await send('run')).statusCode).toBe(422)
    })

    test('external write: a target column hidden by its definition is neither looked up nor compared', async () => {
      const p = await pipelineWorld('hiddentarget')
      const { target, w } = p
      for (const sheetId of [w.sheetId, target.sheetId]) await grant(sheetId, w.operatorId)
      await createRecord(id(`t1_${w.n}`), target.sheetId, { [target.code]: 'MAT-1', [target.name]: 'Bolt' })
      const spare = id(`fspare_${w.n}`)
      await createField(spare, target.sheetId, 'string', {}, 3)
      const define = (fieldId: string, hidden: boolean) => q('UPDATE meta_fields SET property = $2::jsonb WHERE id = $1', [fieldId, JSON.stringify(hidden ? { hidden: true } : {})])
      /** The preview when the source row that matches the stored target row holds this code and name. */
      const preview = async (code: string, name: string) => {
        await q('UPDATE meta_records SET data = $2::jsonb WHERE id = $1', [id(`r1_${w.n}`), JSON.stringify({ [w.code]: code, [w.name]: name })])
        p.tokens.clear()
        const { statusCode, body } = await p.send('external-write/dry-run')
        const { add, update, skip } = body?.data?.counts ?? {}
        return { status: statusCode, code: body?.error?.code, add, update, skip, tokens: p.tokens.size }
      }
      const visible = async () => [await preview('MAT-1', 'Bolt'), await preview('MAT-1', 'Other'), await preview('MAT-9', 'Bolt')]
      const answers = [
        { status: 200, code: undefined, add: 1, update: 0, skip: 1, tokens: 1 },
        { status: 200, code: undefined, add: 1, update: 1, skip: 0, tokens: 1 },
        { status: 200, code: undefined, add: 2, update: 0, skip: 0, tokens: 1 },
      ]
      expect(await visible()).toEqual(answers)

      const refused = { status: 403, code: 'FORBIDDEN', add: undefined, update: undefined, skip: undefined, tokens: 0 }
      for (const column of [target.name, target.code]) {
        await define(column, true)
        expect(await visible()).toEqual([refused, refused, refused])
        await define(column, false)
      }
      // A hidden column that the pipeline does not use changes nothing.
      await define(spare, true)
      expect(await visible()).toEqual(answers)
    })
  })
})
