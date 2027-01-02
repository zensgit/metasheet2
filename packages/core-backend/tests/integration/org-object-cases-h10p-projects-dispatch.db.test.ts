/**
 * MO-H10-P, selected dispatch and selected reduction of a stock-preparation project (MX-40): dispatch the selected
 * increase of a held line, and preflight, apply and recover the reduction of one. Both organizations pull a project of
 * the SAME number from PLM tables in the scratch database, archive the batch, and then the source changes a usage, so
 * each holds a change of its own.
 *
 * Every case has the same shape. `b` sends what `a` was offered under the shared number: refused, and nothing of `a`'s
 * moves. Then `b` does its own, and then `a` sends the very request `b` was refused: it succeeds.
 *
 * A deployment names one handoff chain, and a reduction counts only the determinations made under it, so the chain is
 * pointed at the organization that acts next; while `b` is refused it names `b`.
 *
 * The cases run in the order written.
 */
import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { asOrg } from '../org-isolation/object-cases/h10p-projects-world'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

const plugin$ = createRequire(import.meta.url)
const F = plugin$('../../../../plugins/plugin-integration-core/__tests__/support/stock-preparation-continuation-fixtures.cjs')
const { PLM_STOCK_PREPARATION_BOM_READ_PLAN: READ_PLAN } = plugin$('../../../../plugins/plugin-integration-core/lib/stock-preparation-bom-expansion.cjs')

const ACTION = 'plm.stock-preparation.pull-bom.v1'
const ENV_OBJECT = 'plm_stock_preparation_sandbox_h10pd'
const ROOT = '/api/integration/stock-preparation'
const TABLE = `/api/integration/table-actions/${ACTION}`
/** One project number per flow, each in both organizations, each with parts of its own. */
const N = { up: 'H10PD-UP', down: 'H10PD-DOWN' } as const
type Org = 'a' | 'b'
const ADMIN: Record<Org, ActorKey> = { a: 'aAdmin', b: 'bAdmin' }
const MEMBER: Record<Org, ActorKey> = { a: 'aMember', b: 'bMember' }

const COLUMNS: Record<string, string[]> = {
  DN_PDM_PathExAttrInfo: ['FileCode text', 'Parent_OBJ_ID text'],
  DN_PDM_PathInfo: ['OBJ_ID text'],
  DN_PDM_OrderHeadInfo: ['OBJ_ID text', 'path_id text'],
  DN_PDM_OrderDetailInfo: ['order_id text', 'part_id text', 'quantity text', 'sort_id int'],
  DN_PDM_PartLibraryInfo: ['OBJ_ID text', 'IdentityNo text', 'IdentityName text', 'Material text', 'SysVer text', 'Spec text', 'Unit text'],
  DN_PDM_BomHeadInfo: ['part_id text', 'bom_id text', 'SysVer text', 'bom_able boolean'],
  DN_PDM_BomDetailsInfo: ['bom_pid text', 'part_id text', 'Bom_ExAttr1 text', 'sort_id int'],
}

describe.skipIf(!url)('MO-H10-P object cases: selected dispatch and reduction, each organization on its own', () => {
  let fx: MultiOrgFixture
  let directory: string
  let handoff: string

  const rows = async (sql: string, ...params: unknown[]): Promise<any[]> => (await fx.db.query(sql, params)).rows
  const call = (actor: ActorKey, method: string, path: string, body?: unknown): Promise<Reply> => fx.call(actor, method, path, { body })
  const done = async (actor: ActorKey, method: string, path: string, body?: unknown): Promise<any> => {
    const reply = await call(actor, method, path, body)
    expect(reply.status, `${actor} ${method} ${path} ${reply.text.slice(0, 900)}`).toBeLessThan(300)
    return reply.data?.data
  }

  const chain = (tenantId: string, [entry, procurement, warehouse]: string[]): unknown => ({
    tenantId,
    steps: [
      { key: 'prep_entry', handlerUserIds: [entry] },
      { key: 'process', handlerUserIds: [procurement], editableFieldKeys: ['leadTimeDays', 'procurementDone'] },
      { key: 'planning', handlerUserIds: [warehouse], editableFieldKeys: ['notes', 'warehouseDone'] },
    ],
  })

  async function connect(): Promise<void> {
    for (const [table, columns] of Object.entries(COLUMNS)) await fx.db.query(`CREATE TABLE ${table.toLowerCase()} (${columns.join(', ')})`)
    const parsed = new URL(url!)
    for (const org of ['a', 'b'] as const) {
      const dataSource = `ds-h10pd-${org}-${randomUUID().slice(0, 8)}`
      const source = await done(ADMIN[org], 'POST', '/api/data-sources', {
        id: dataSource, name: dataSource, type: 'postgres',
        connection: { host: parsed.hostname, port: Number(parsed.port || 5432), database: new URL(process.env.DATABASE_URL!).pathname.slice(1) },
        credentials: { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) },
        options: { readOnly: true },
        poolConfig: { min: 0, max: 2, idleTimeout: 1000 },
      })
      await done(ADMIN[org], 'POST', '/api/integration/external-systems', {
        id: `plm-h10pd-${org}`, name: `plm-h10pd-${org}`, kind: 'data-source:sql-readonly', role: 'source', status: 'active',
        config: { dataSourceId: source.id },
      })
      await fx.db.query(`INSERT INTO integration_stock_prep_source_binding (id, tenant_id, action_id, external_system_id)
        VALUES ($1, $2, $3, $4)`, [`h10pd-binding-${org}`, fx.orgs[org], ACTION, `plm-h10pd-${org}`])
    }
  }

  /** One assembly with one component, used four times. */
  async function seed(flow: keyof typeof N): Promise<void> {
    const source = F.project({
      projectNo: N[flow], orders: [{ part: `root-${flow}`, qty: 1 }], boms: { [`root-${flow}`]: [{ part: `part-${flow}`, usage: 4 }] },
      parts: [
        F.part(`root-${flow}`, `ROOT-${flow}`, 'Assembly', { Spec: 'ROOT-MODEL', Unit: '件' }),
        F.part(`part-${flow}`, `PART-${flow}`, 'Component', { Spec: 'M1', Unit: '件' }),
      ],
    })
    for (const [table, list] of Object.entries(source as Record<string, Array<Record<string, unknown>>>)) {
      const columns = COLUMNS[table]!.map(column => column.split(' ')[0]!)
      for (const row of list) {
        await fx.db.query(`INSERT INTO ${table.toLowerCase()} (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
          columns.map(column => row[column] ?? null))
      }
    }
  }
  const usage = (flow: keyof typeof N, quantity: number): Promise<unknown> =>
    fx.db.query('UPDATE dn_pdm_bomdetailsinfo SET bom_exattr1 = $1 WHERE bom_pid = $2', [String(quantity), `BOM-root-${flow}`])

  const registration = async (org: Org, projectNo: string): Promise<any> =>
    (await rows('SELECT * FROM integration_stock_prep_project_target WHERE tenant_id = $1 AND project_no = $2', fx.orgs[org], projectNo))[0]

  const dryRun = (org: Org, projectNo: string): Promise<any> => done(ADMIN[org], 'POST', `${TABLE}/dry-run`, { parameters: { projectNo } })

  /** The puller's first pull and the archive of its batch. */
  async function firstPull(org: Org, projectNo: string): Promise<void> {
    await done(ADMIN[org], 'POST', `${ROOT}/projects/${projectNo}/target`, { purpose: 'pull' })
    await fx.db.query(`UPDATE integration_stock_prep_project_target
      SET pilot_enabled_at = now(), pilot_enabled_by = 'h10p', pilot_readiness_version = 1
      WHERE tenant_id = $1 AND project_no = $2`, [fx.orgs[org], projectNo])
    const preview = await dryRun(org, projectNo)
    expect(preview.status, JSON.stringify(preview.evidence ?? preview).slice(0, 1500)).toBe('ready')
    const applied = await done(ADMIN[org], 'POST', `${TABLE}/apply`, { parameters: { projectNo }, confirm: { dryRunToken: preview.dryRunToken } })
    await done(ADMIN[org], 'POST', `${TABLE}/mvp-persist`,
      { parameters: { projectNo }, sourceScopeDigest: applied.sourceScopeDigest, sourceContentDigest: applied.sourceContentDigest })
  }

  const refresh = (projectNo: string, path: string): string => `${ROOT}/projects/${projectNo}/refresh${path}`

  beforeAll(async () => {
    const stage = 'default:integration-core'
    const physical = (prefix: string, ...parts: string[]): string => `${prefix}_${createHash('sha1').update(parts.join(':')).digest('hex').slice(0, 24)}`
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_MODE', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS', ENV_OBJECT)
    vi.stubEnv('STOCK_PREP_SANDBOX_CAPTURE_SELECTED_DISPATCH_PREVIEWS_ENABLED', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED', 'true')
    // The chain of one organization, as a deployment names it. The server reads the file at each execution check; the
    // people are known only once the fixture is made, so a first version only has to be well formed.
    directory = await mkdtemp(path.join(tmpdir(), 'h10pd-'))
    handoff = path.join(directory, 'handoff.json')
    await writeFile(handoff, JSON.stringify(chain('default', ['nobody-1', 'nobody-2', 'nobody-3'])))
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH', handoff)
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON', JSON.stringify([{
      actionId: ACTION,
      source: {
        externalSystemId: 'plm-h10pd-a', kind: 'data-source:sql-readonly',
        readPlan: { ...READ_PLAN, part: { ...READ_PLAN.part, specField: 'Spec', designUnitField: 'Unit' } },
      },
      target: {
        sheetId: physical('sheet', stage, ENV_OBJECT), objectId: ENV_OBJECT, keyField: 'idempotencyKey',
        fieldIdMap: Object.fromEntries(['projectNo', 'idempotencyKey'].map(id => [id, physical('fld', stage, ENV_OBJECT, id)])),
      },
    }]))
    fx = await createMultiOrgFixture(url!)
    const plugin: any = fx.pluginContext('plugin-integration-core')
    await asOrg(fx.orgs.a, () => plugin.api.multitable.provisioning.ensureObject({
      projectId: stage,
      descriptor: { id: ENV_OBJECT, name: 'h10pd shared', fields: ['projectNo', 'idempotencyKey'].map(id => ({ id, name: id, type: 'string' })) },
    }))
    await connect()
    await seed('up')
    await seed('down')
    for (const org of ['a', 'b'] as const) {
      await done(ADMIN[org], 'POST', `${ROOT}/mvp/ensure`, {})
      await done(ADMIN[org], 'POST', `${ROOT}/mvp/options/sync`, {})
      await firstPull(org, N.up)
      await firstPull(org, N.down)
    }
    await usage('up', 6)
    await usage('down', 2)
    for (const org of ['a', 'b'] as const) {
      for (const projectNo of [N.up, N.down]) {
        const preview = await dryRun(org, projectNo)
        expect(preview.status, JSON.stringify(preview.evidence ?? preview).slice(0, 1500)).toBe('suspended')
      }
    }
  }, 900_000)

  afterAll(async () => {
    await fx?.close()
    await rm(directory, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }, 120_000)

  const LEDGERS = ['integration_stock_prep_refresh_state', 'integration_stock_prep_refresh_hold', 'integration_stock_prep_change_plan',
    'integration_stock_prep_refresh_execution', 'integration_stock_prep_selected_source',
    'integration_stock_prep_selected_reduction_receipt'] as const
  /** Everything these routes could move: the project's ledgers, its registration and the sheet's rows. */
  async function held(org: Org, projectNo: string): Promise<unknown> {
    const { id, sheet_id: sheet } = await registration(org, projectNo)
    const out: unknown[] = []
    for (const table of LEDGERS) {
      out.push(await rows(`SELECT to_jsonb(t)::text AS row FROM ${table} t
        WHERE to_jsonb(t)->>'registration_id' = $1 OR (to_jsonb(t)->>'tenant_id' = $2 AND to_jsonb(t)->>'project_no' = $3) ORDER BY 1`,
      id, fx.orgs[org], projectNo))
    }
    out.push(await rows('SELECT id, version, data::text AS data FROM meta_records WHERE sheet_id = $1 ORDER BY id', sheet))
    return out
  }
  const sheetRows = async (org: Org, projectNo: string): Promise<Array<{ id: string; version: number; data: Record<string, unknown> }>> =>
    rows('SELECT id, version, data FROM meta_records WHERE sheet_id = $1 ORDER BY id', (await registration(org, projectNo)).sheet_id)

  /** What the change-plan page offers for the one held line, and the echo a decision about it sends back. */
  async function offered(org: Org, projectNo: string): Promise<{ echo: Record<string, any>; holdId: string; candidate: any }> {
    const page = await done(ADMIN[org], 'GET', refresh(projectNo, '/change-plans/current'))
    const holds = await done(ADMIN[org], 'GET', refresh(projectNo, '/holds'))
    const [line] = page.selectedDispatch.holds
    const p = page.proposal
    return {
      holdId: line.holdId,
      candidate: line.candidates[0],
      echo: {
        confirmProjectNo: projectNo, holdIds: p.holdIds, holdSetFingerprint: p.holdSetFingerprint, planFingerprint: p.planFingerprint,
        sourceContentDigest: p.sourceContentDigest, decisionVersion: page.refresh.decisionVersion, readReceipt: holds.readReceipt.id,
        deferredHoldIds: [],
      },
    }
  }

  /** The same body with every id and digest replaced by one nobody has, in the same shape. */
  const nobodys = <T,>(body: T): T => JSON.parse(JSON.stringify(body).replace(/[0-9a-f]{8,}/g, found => '0'.repeat(found.length)))

  /** `b` sends what `a` was offered: refused as a request naming what nobody has, and nothing of `a`'s moves. */
  async function refusedToB(projectNo: string, suffix: string, theirs: Record<string, unknown>): Promise<void> {
    const before = await held('a', projectNo)
    const foreign = await call('bAdmin', 'POST', refresh(projectNo, suffix), theirs)
    const unknown = await call('bAdmin', 'POST', refresh(projectNo, suffix), nobodys(theirs))
    expect([400, 403, 404, 409, 422], `${suffix} ${foreign.status} ${foreign.text.slice(0, 400)}`).toContain(foreign.status)
    expect([foreign.status, foreign.code], `${suffix}: ${foreign.text.slice(0, 400)} vs ${unknown.text.slice(0, 400)}`)
      .toEqual([unknown.status, unknown.code])
    expect(await held('a', projectNo), `${suffix}: nothing of a's moved`).toEqual(before)
  }

  it('POST …/refresh/change-plans/dispatch-selected', async () => {
    const body = async (org: Org): Promise<Record<string, unknown>> => {
      const { echo, holdId, candidate } = await offered(org, N.up)
      expect(candidate.effect).toBe('supplement')
      return { ...echo, disposition: { holdId, mode: 'supplement', comparisonSelection: candidate.selection } }
    }
    const a = await body('a')
    const b = await body('b')
    await refusedToB(N.up, '/change-plans/dispatch-selected', a)
    for (const [org, own] of [['b', b], ['a', a]] as const) {
      const before = await sheetRows(org, N.up)
      const sent = await done(ADMIN[org], 'POST', refresh(N.up, '/change-plans/dispatch-selected'), own)
      expect(sent.receipt.quantity, JSON.stringify(sent).slice(0, 400)).toBe(2)
      const after = await sheetRows(org, N.up)
      expect(after.map(row => row.id)).toContain(sent.receipt.recordId)
      expect(after.length).toBe(before.length + 1)
    }
  }, 300_000)

  // A deployment names ONE handoff chain, and the determinations below count only for the organization it names. So a
  // reduction is possible for one organization at a time: the chain is pointed at whoever acts next.
  const point = (org: Org): Promise<void> =>
    writeFile(handoff, JSON.stringify(chain(fx.orgs[org], [fx.users[ADMIN[org]], fx.users[MEMBER[org]], fx.users[ADMIN[org]]])))

  /** The two roles say how much of the row is still not executed: what a reduction is bounded by. */
  async function determine(org: Org, candidate: any): Promise<void> {
    await point(org)
    await fx.db.query(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled, source)
      VALUES ($1, 'stock-prep', true, 'test_fixture') ON CONFLICT DO NOTHING`, [fx.users[MEMBER[org]]])
    const { id: registrationId, sheet_id: sheet } = await registration(org, N.down)
    const [reference] = candidate.references
    for (const [actor, role, expectedRevision] of [[MEMBER[org], 'procurement', 0], [ADMIN[org], 'warehouse', 1]] as const) {
      await done(actor, 'POST', `/api/multitable/sheets/${sheet}/stock-prep-execution-checks`, {
        ...reference, registrationId, snapshotBatchId: candidate.selection.snapshotBatchId,
        snapshotVersion: candidate.selection.snapshotVersion, role, expectedRevision, action: 'confirm', quantity: 2,
      })
    }
  }

  const commands: Partial<Record<Org, Record<string, unknown>>> = {}
  const reductions: Partial<Record<Org, Record<string, unknown>>> = {}

  it('POST …/refresh/change-plans/preflight-reduction', async () => {
    for (const org of ['b', 'a'] as const) {
      await determine(org, (await offered(org, N.down)).candidate)
      const { echo, holdId, candidate } = await offered(org, N.down)
      expect(candidate.reduction.maxReduction, JSON.stringify(candidate.reduction)).toBeGreaterThanOrEqual(2)
      const { fingerprint, rows: lines } = candidate.reduction.preflight
      reductions[org] = {
        ...echo, disposition: {
          holdId, mode: 'reduce', treatment: 'keep', comparisonSelection: candidate.selection, fingerprint,
          allocations: lines.map(({ recordId, recordVersion }: { recordId: string; recordVersion: number }) => ({ recordId, recordVersion, reduceBy: 2 })),
        },
      }
    }
    // The chain names `b` while `b` is refused: what refuses it is not that it could not reduce. It is refused while the
    // chain names `a` as well, where `a`'s confirmations count: what refuses it is whose they are.
    for (const org of ['b', 'a'] as const) {
      if (org === 'b') {
        await point('a')
        await refusedToB(N.down, '/change-plans/preflight-reduction', reductions.a!)
      }
      await point(org)
      if (org === 'b') await refusedToB(N.down, '/change-plans/preflight-reduction', reductions.a!)
      const verified = await done(ADMIN[org], 'POST', refresh(N.down, '/change-plans/preflight-reduction'), reductions[org])
      expect(verified.status).toBe('verified')
    }
  }, 300_000)

  it('POST …/refresh/change-plans/apply-reduction', async () => {
    for (const org of ['a', 'b'] as const) commands[org] = { ...reductions[org]!, confirmReduction: true, operationId: randomUUID() }
    for (const org of ['b', 'a'] as const) {
      if (org === 'b') {
        await point('a')
        await refusedToB(N.down, '/change-plans/apply-reduction', commands.a!)
      }
      await point(org)
      if (org === 'b') await refusedToB(N.down, '/change-plans/apply-reduction', commands.a!)
      const versions = (await sheetRows(org, N.down)).map(row => row.version)
      await done(ADMIN[org], 'POST', refresh(N.down, '/change-plans/apply-reduction'), commands[org])
      expect((await sheetRows(org, N.down)).map(row => row.version)).not.toEqual(versions)
      const receipts = await rows(`SELECT 1 FROM integration_stock_prep_selected_reduction_receipt t
        WHERE to_jsonb(t)->>'registration_id' = $1`, (await registration(org, N.down)).id)
      expect(receipts).toHaveLength(1)
    }
  }, 300_000)

  it('POST …/refresh/change-plans/recover-reduction', async () => {
    for (const org of ['b', 'a'] as const) {
      if (org === 'b') {
        await point('a')
        await refusedToB(N.down, '/change-plans/recover-reduction', commands.a!)
      }
      await point(org)
      if (org === 'b') await refusedToB(N.down, '/change-plans/recover-reduction', commands.a!)
      const recovered = await done(ADMIN[org], 'POST', refresh(N.down, '/change-plans/recover-reduction'), commands[org])
      expect(JSON.stringify(recovered)).toContain(commands[org]!.operationId as string)
    }
  }, 300_000)
})
