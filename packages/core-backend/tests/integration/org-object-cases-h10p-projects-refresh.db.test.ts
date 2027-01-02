/**
 * MO-H10-P, the refresh decisions of a stock-preparation project (MX-40): the rows whose control needs a PLM source that
 * a pull really reads. The source here is a set of PLM tables in the scratch database, reached by each organization
 * through a read-only data source of its own. Both organizations pull a project of the SAME number, so the same change
 * of the source leaves each with holds, plans and executions of its own.
 *
 * Every case has the same shape. `b` sends what `a` was offered under the shared number: refused, answered as a request
 * naming ids nobody has, and nothing of `a`'s moves. Then `b` does its own, and then `a` sends the very request `b` was
 * refused: it succeeds, which is what shows the refusal was about the organization and not about the request.
 *
 * The cases run in the order written.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { asOrg, lib } from '../org-isolation/object-cases/h10p-projects-world'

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

// The rows of the plugin's own change-plan and continuation suites, so the source changes in ways those lanes know.
const F = createRequire(import.meta.url)('../../../../plugins/plugin-integration-core/__tests__/support/stock-preparation-continuation-fixtures.cjs')

const ACTION = 'plm.stock-preparation.pull-bom.v1'
const ENV_OBJECT = 'plm_stock_preparation_sandbox_h10pr'
const ROOT = '/api/integration/stock-preparation'
const TABLE = `/api/integration/table-actions/${ACTION}`
/** One project number per flow, each in both organizations. */
const N = { plan: 'H10PR-PLAN', cont: 'H10PR-CONT', exec: 'H10PR-EXEC' } as const
type Org = 'a' | 'b'
const MEMBER: Record<Org, ActorKey> = { a: 'aMember', b: 'bMember' }
const ADMIN: Record<Org, ActorKey> = { a: 'aAdmin', b: 'bAdmin' }

const COLUMNS: Record<string, string[]> = {
  DN_PDM_PathExAttrInfo: ['FileCode text', 'Parent_OBJ_ID text'],
  DN_PDM_PathInfo: ['OBJ_ID text'],
  DN_PDM_OrderHeadInfo: ['OBJ_ID text', 'path_id text'],
  DN_PDM_OrderDetailInfo: ['order_id text', 'part_id text', 'quantity text', 'sort_id int'],
  DN_PDM_PartLibraryInfo: ['OBJ_ID text', 'IdentityNo text', 'IdentityName text', 'Material text', 'SysVer text'],
  DN_PDM_BomHeadInfo: ['part_id text', 'bom_id text', 'SysVer text', 'bom_able boolean'],
  DN_PDM_BomDetailsInfo: ['bom_pid text', 'part_id text', 'Bom_ExAttr1 text', 'sort_id int'],
}
const names = (table: string): string[] => COLUMNS[table]!.map(column => column.split(' ')[0]!)

describe.skipIf(!url)('MO-H10-P object cases: the refresh decisions of a project, each organization on its own', () => {
  let fx: MultiOrgFixture
  let directory: string

  const rows = async (sql: string, ...params: unknown[]): Promise<any[]> => (await fx.db.query(sql, params)).rows
  const call = (actor: ActorKey, method: string, path: string, body?: unknown): Promise<Reply> => fx.call(actor, method, path, { body })
  const done = async (actor: ActorKey, method: string, path: string, body?: unknown): Promise<any> => {
    const reply = await call(actor, method, path, body)
    expect(reply.status, `${actor} ${method} ${path} ${reply.text.slice(0, 700)}`).toBeLessThan(300)
    return reply.data?.data
  }

  // -- The source ------------------------------------------------------------------------------------------------

  /** What names a row: projects share parts and BOMs, and a changed one stays changed. */
  const KEY: Record<string, string[]> = {
    DN_PDM_PartLibraryInfo: ['OBJ_ID'], DN_PDM_BomHeadInfo: ['part_id', 'bom_id'], DN_PDM_BomDetailsInfo: ['bom_pid', 'part_id'],
  }
  /** Adds rows the source does not hold yet. */
  async function feed(source: Record<string, Array<Record<string, unknown>>>): Promise<void> {
    for (const [table, list] of Object.entries(source)) {
      const columns = names(table)
      const key = KEY[table] ?? columns
      const where = key.map((column, i) => `${column.toLowerCase()} IS NOT DISTINCT FROM $${i + 1}`).join(' AND ')
      for (const row of list) {
        const values = columns.map(column => row[column] ?? null)
        const held = await rows(`SELECT 1 FROM ${table.toLowerCase()} WHERE ${where}`, ...key.map(column => row[column] ?? null))
        if (held.length === 0) {
          await fx.db.query(`INSERT INTO ${table.toLowerCase()} (${columns.join(', ')})
            VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, values)
        }
      }
    }
  }

  async function connect(): Promise<void> {
    for (const [table, columns] of Object.entries(COLUMNS)) await fx.db.query(`CREATE TABLE ${table.toLowerCase()} (${columns.join(', ')})`)
    const parsed = new URL(url!)
    for (const org of ['a', 'b'] as const) {
      const dataSource = `ds-h10pr-${org}-${randomUUID().slice(0, 8)}`
      const source = await done(ADMIN[org], 'POST', '/api/data-sources', {
        id: dataSource, name: dataSource, type: 'postgres',
        // The scratch database of this run holds the tables; the fixture's server was pointed at it.
        connection: { host: parsed.hostname, port: Number(parsed.port || 5432), database: new URL(process.env.DATABASE_URL!).pathname.slice(1) },
        credentials: { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) },
        options: { readOnly: true },
        poolConfig: { min: 0, max: 2, idleTimeout: 1000 },
      })
      await done(ADMIN[org], 'POST', '/api/integration/external-systems', {
        id: `plm-h10pr-${org}`, name: `plm-h10pr-${org}`, kind: 'data-source:sql-readonly', role: 'source', status: 'active',
        config: { dataSourceId: source.id },
      })
      await fx.db.query(`INSERT INTO integration_stock_prep_source_binding (id, tenant_id, action_id, external_system_id)
        VALUES ($1, $2, $3, $4)`, [`h10pr-binding-${org}`, fx.orgs[org], ACTION, `plm-h10pr-${org}`])
    }
  }

  // -- A project and its sheet -------------------------------------------------------------------------------------

  const registration = async (org: Org, projectNo: string): Promise<any> =>
    (await rows('SELECT * FROM integration_stock_prep_project_target WHERE tenant_id = $1 AND project_no = $2', fx.orgs[org], projectNo))[0]

  /** Creates the project's sheet the way a puller does, and enables the pilot on it (written as the enable writes it). */
  async function createProject(org: Org, projectNo: string): Promise<void> {
    await done(MEMBER[org], 'POST', `${ROOT}/projects/${projectNo}/target`, { purpose: 'pull' })
    await fx.db.query(`UPDATE integration_stock_prep_project_target
      SET pilot_enabled_at = now(), pilot_enabled_by = 'h10p', pilot_readiness_version = 1
      WHERE tenant_id = $1 AND project_no = $2`, [fx.orgs[org], projectNo])
  }
  const dryRun = (actor: ActorKey, projectNo: string): Promise<any> => done(actor, 'POST', `${TABLE}/dry-run`, { parameters: { projectNo } })
  const apply = (actor: ActorKey, projectNo: string, dryRunToken: string): Promise<Reply> =>
    call(actor, 'POST', `${TABLE}/apply`, { parameters: { projectNo }, confirm: { dryRunToken } })
  async function pull(org: Org, projectNo: string): Promise<void> {
    const preview = await dryRun(MEMBER[org], projectNo)
    expect(preview.status, JSON.stringify(preview.evidence ?? preview).slice(0, 1500)).toBe('ready')
    const applied = await apply(MEMBER[org], projectNo, preview.dryRunToken)
    expect(applied.status, applied.text.slice(0, 600)).toBe(200)
  }

  const fieldsOf = async (org: Org, projectNo: string, fieldIds: string[]): Promise<Record<string, string>> => {
    const { object_id: objectId } = await registration(org, projectNo)
    const plugin: any = fx.pluginContext('plugin-integration-core')
    return asOrg(fx.orgs[org], () => plugin.api.multitable.provisioning.resolveFieldIds({
      projectId: `${fx.orgs[org]}:integration-core`, objectId, fieldIds,
    }))
  }
  /** A person's note on the row of a component: a column no pull owns. */
  async function writeNote(org: Org, projectNo: string, component: string): Promise<void> {
    const { sheet_id: sheet } = await registration(org, projectNo)
    const field = await fieldsOf(org, projectNo, ['componentSourceId', 'notes'])
    const changed = await rows(`UPDATE meta_records SET data = data || jsonb_build_object($3::text, $4::text), version = version + 1
      WHERE sheet_id = $1 AND data ->> $2 = $5 RETURNING id`, sheet, field.componentSourceId, field.notes, `note-${org}`, component)
    expect(changed.length, `${org} ${component}`).toBeGreaterThan(0)
  }

  // -- What an organization holds for a project ----------------------------------------------------------------------

  const LEDGERS = ['integration_stock_prep_refresh_state', 'integration_stock_prep_refresh_hold', 'integration_stock_prep_change_plan',
    'integration_stock_prep_continuation', 'integration_stock_prep_refresh_execution'] as const
  /** Everything a decision could move: the ledgers, the registration and the sheet's rows. */
  async function held(org: Org, projectNo: string): Promise<unknown> {
    const { sheet_id: sheet } = await registration(org, projectNo)
    const out: unknown[] = []
    for (const table of LEDGERS) {
      out.push(await rows(`SELECT to_jsonb(t)::text AS row FROM ${table} t WHERE t.tenant_id = $1 AND t.project_no = $2 ORDER BY 1`, fx.orgs[org], projectNo))
    }
    out.push(await rows('SELECT id, version, data::text AS data FROM meta_records WHERE sheet_id = $1 ORDER BY id', sheet))
    return out
  }

  const refresh = (projectNo: string, path: string): string => `${ROOT}/projects/${projectNo}/refresh${path}`

  /**
   * `b` sends `theirs`, which `a` was offered: refused, as `nobodys` is. `a`'s records do not move.
   * `nobodys` is the same body with every id replaced by one nobody has.
   */
  async function refusedToB(projectNo: string, path: string, theirs: Record<string, unknown>, nobodys: Record<string, unknown>, actor: ActorKey = 'bMember'): Promise<void> {
    const before = await held('a', projectNo)
    const foreign = await call(actor, 'POST', refresh(projectNo, path), theirs)
    const unknown = await call(actor, 'POST', refresh(projectNo, path), nobodys)
    expect([400, 403, 404, 409, 422], `${path} ${foreign.status} ${foreign.text.slice(0, 400)}`).toContain(foreign.status)
    expect([foreign.status, foreign.code], `${path}: ${foreign.text.slice(0, 400)} vs ${unknown.text.slice(0, 400)}`)
      .toEqual([unknown.status, unknown.code])
    expect(await held('a', projectNo), `${path}: nothing of a's moved`).toEqual(before)
  }

  const nobodyIds = (holdIds: string[]): string[] => holdIds.map(() => randomUUID())
  const FINGERPRINT = '0'.repeat(64)

  /** The confirm body exactly as the change-plan page offers it, with a receipt over the content holds. */
  async function offered(org: Org, projectNo: string): Promise<{ page: any; body: Record<string, any> }> {
    const page = await done(MEMBER[org], 'GET', refresh(projectNo, '/change-plans/current'))
    const holds = await done(MEMBER[org], 'GET', refresh(projectNo, '/holds'))
    const p = page.proposal
    return {
      page,
      body: {
        confirmProjectNo: projectNo, holdIds: p.holdIds, holdSetFingerprint: p.holdSetFingerprint, planFingerprint: p.planFingerprint,
        sourceContentDigest: p.sourceContentDigest, readReceipt: holds.readReceipt.id,
      },
    }
  }

  beforeAll(async () => {
    const stage = 'default:integration-core'
    const { createHash } = await import('node:crypto')
    const physical = (prefix: string, ...parts: string[]): string => `${prefix}_${createHash('sha1').update(parts.join(':')).digest('hex').slice(0, 24)}`
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    // What the pilot enable asks of a deployment: its declarations, the verified tenant claim and the pull batches.
    directory = await mkdtemp(path.join(tmpdir(), 'h10pr-'))
    const pilot = path.join(directory, 'pilot.json')
    await writeFile(pilot, JSON.stringify({ specReadPlanSlot: 'not_applicable', customerPack: 'not_applicable' }))
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH', pilot)
    vi.stubEnv('MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED', 'true')
    vi.stubEnv('STOCK_PREP_PULL_BATCH_ENABLED', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_MODE', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS', ENV_OBJECT)
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON', JSON.stringify([{
      actionId: ACTION, source: { externalSystemId: 'plm-h10pr-a', kind: 'data-source:sql-readonly' },
      target: {
        sheetId: physical('sheet', stage, ENV_OBJECT), objectId: ENV_OBJECT,
        fieldIdMap: Object.fromEntries(['projectNo', 'idempotencyKey'].map(id => [id, physical('fld', stage, ENV_OBJECT, id)])),
      },
    }]))
    fx = await createMultiOrgFixture(url!)
    const plugin: any = fx.pluginContext('plugin-integration-core')
    // The deployment table: a sheet of `a` that the plugin owns.
    await asOrg(fx.orgs.a, () => plugin.api.multitable.provisioning.ensureObject({
      projectId: stage,
      descriptor: { id: ENV_OBJECT, name: 'h10pr shared', fields: ['projectNo', 'idempotencyKey'].map(id => ({ id, name: id, type: 'string' })) },
    }))
    await connect()
    await feed(F.project({ projectNo: N.plan, orders: [{ part: 'S-001', qty: 10 }], parts: F.PARTS, boms: {
      'S-001': [{ part: 'PART-A', usage: 2 }, { part: 'PART-B', usage: 3 }], 'PART-A': [{ part: 'PART-C', usage: 4 }],
    } }))
    for (const org of ['a', 'b'] as const) {
      await createProject(org, N.plan)
      await pull(org, N.plan)
      await writeNote(org, N.plan, 'PART-A')
    }
    // The source moves: a material and two usages. Each organization's next preview suspends on holds of its own.
    await fx.db.query("UPDATE dn_pdm_partlibraryinfo SET material = 'M-ALU-H10PR' WHERE obj_id = 'PART-A'")
    await fx.db.query("UPDATE dn_pdm_bomdetailsinfo SET bom_exattr1 = '4' WHERE bom_pid = 'BOM-S-001' AND part_id = 'PART-B'")
    await fx.db.query("UPDATE dn_pdm_bomdetailsinfo SET bom_exattr1 = '4' WHERE bom_pid = 'BOM-PART-A' AND part_id = 'PART-C'")
    for (const org of ['a', 'b'] as const) {
      const preview = await dryRun(MEMBER[org], N.plan)
      expect(preview.status, JSON.stringify(preview.evidence ?? preview).slice(0, 1500)).toBe('suspended')
    }
  }, 900_000)

  afterAll(async () => {
    await fx?.close()
    await rm(directory, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }, 120_000)

  it('POST …/refresh/change-plans/selection-check', async () => {
    const selection = async (org: Org): Promise<Record<string, unknown>> => {
      const { page, body } = await offered(org, N.plan)
      const [deferred] = body.holdIds
      return { ...body, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [deferred] }
    }
    const a = await selection('a')
    const b = await selection('b')
    const ids = nobodyIds(a.holdIds as string[])
    await refusedToB(N.plan, '/change-plans/selection-check', a,
      { ...a, holdIds: ids, deferredHoldIds: [ids[0]], holdSetFingerprint: FINGERPRINT, planFingerprint: FINGERPRINT, readReceipt: '0'.repeat(32) })
    expect((await done('bMember', 'POST', refresh(N.plan, '/change-plans/selection-check'), b)).state).toBe('selection_checked')
    expect((await done('aMember', 'POST', refresh(N.plan, '/change-plans/selection-check'), a)).state).toBe('selection_checked')
  }, 300_000)

  const written: Partial<Record<Org, string>> = {}

  it('POST …/refresh/change-plans/confirm', async () => {
    const a = await offered('a', N.plan)
    const b = await offered('b', N.plan)
    await refusedToB(N.plan, '/change-plans/confirm', a.body, {
      ...a.body, holdIds: nobodyIds(a.body.holdIds), holdSetFingerprint: FINGERPRINT, planFingerprint: FINGERPRINT, readReceipt: '0'.repeat(32),
    })
    for (const [org, body] of [['b', b.body], ['a', a.body]] as const) {
      const confirmed = await done(MEMBER[org], 'POST', refresh(N.plan, '/change-plans/confirm'), body)
      expect(confirmed.state).toBe('confirmed_pending_execution')
      written[org] = confirmed.changePlanId
      const [plan] = await rows('SELECT tenant_id, status FROM integration_stock_prep_change_plan WHERE id = $1', confirmed.changePlanId)
      expect(plan).toEqual({ tenant_id: fx.orgs[org], status: 'confirmed' })
    }
  }, 300_000)

  it('POST …/refresh/change-reviews/complete', async () => {
    const review = async (org: Org): Promise<Record<string, unknown>> => {
      // The write of the confirmed plan, then its page: the digest the review binds and a receipt over it.
      const replan = await dryRun(MEMBER[org], N.plan)
      expect(replan.dryRunToken, JSON.stringify(replan).slice(0, 600)).toBeTruthy()
      const applied = await apply(MEMBER[org], N.plan, replan.dryRunToken)
      expect(applied.status, applied.text.slice(0, 600)).toBe(200)
      const page = await done(MEMBER[org], 'GET', refresh(N.plan, '/change-plans/current'))
      return {
        confirmProjectNo: N.plan, changePlanId: written[org], contentDigest: page.current.written.writtenContentDigest,
        conclusion: 'handled', readReceipt: page.readReceipt.id,
      }
    }
    const a = await review('a')
    const b = await review('b')
    await refusedToB(N.plan, '/change-reviews/complete', a, { ...a, changePlanId: randomUUID(), readReceipt: '0'.repeat(32) })
    for (const [org, body] of [['b', b], ['a', a]] as const) {
      await done(MEMBER[org], 'POST', refresh(N.plan, '/change-reviews/complete'), body)
      const [plan] = await rows('SELECT tenant_id, status FROM integration_stock_prep_change_plan WHERE id = $1', written[org])
      expect(plan).toEqual({ tenant_id: fx.orgs[org], status: 'reviewed' })
    }
  }, 300_000)

  it('POST …/refresh/continuations/confirm', async () => {
    // A first pull of another project, then its component moves under a new parent: a candidate hold for each.
    const parts = F.PARTS
    await feed(F.project({ projectNo: N.cont, orders: [{ part: 'S-001', qty: 10 }], parts, boms: {} }))
    for (const org of ['a', 'b'] as const) {
      await createProject(org, N.cont)
      await pull(org, N.cont)
    }
    const moved = F.secondPullSource()
    const renamed = (table: string): Array<Record<string, unknown>> => JSON.parse(JSON.stringify(moved[table]).split(F.PROJECT_NO).join(N.cont))
    await fx.db.query('DELETE FROM dn_pdm_orderdetailinfo WHERE order_id = $1', [`${N.cont}-ORDER-1`])
    await feed(Object.fromEntries(Object.keys(COLUMNS).map(table => [table, renamed(table)])))
    const offer = async (org: Org): Promise<Record<string, unknown>> => {
      const preview = await dryRun(MEMBER[org], N.cont)
      expect(preview.status, JSON.stringify(preview.evidence ?? preview).slice(0, 1500)).toBe('suspended')
      const [hold] = await rows(`SELECT * FROM integration_stock_prep_refresh_hold
        WHERE tenant_id = $1 AND project_no = $2 AND kind = 'continuation_candidate' AND status = 'open' AND confirmable`, fx.orgs[org], N.cont)
      expect(hold, `${org} has one confirmable candidate`).toBeTruthy()
      const first = await done(MEMBER[org], 'GET', refresh(N.cont, `/holds?holdId=${hold.id}`))
      const entry = first.page.holds.find((item: { id: string }) => item.id === hold.id)
      let receipt = first.readReceipt
      for (let index = 1; index < (entry.pairPage ? entry.pairPage.count : 1); index += 1) {
        receipt = (await done(MEMBER[org], 'GET', refresh(N.cont, `/holds?holdId=${hold.id}&pairCursor=${index}&receipt=${receipt.id}`))).readReceipt
      }
      return {
        confirmProjectNo: N.cont, holdId: hold.id, holdFingerprint: hold.fingerprint, comparisonFingerprint: hold.comparison_fingerprint,
        evidenceFingerprint: hold.evidence_fingerprint, candidateId: entry.pairingFingerprint, readReceipt: receipt.id,
        basis: { kind: 'puller_confirmed_same_demand' }, acknowledge: { historyUnknown: true },
      }
    }
    const a = await offer('a')
    const b = await offer('b')
    await refusedToB(N.cont, '/continuations/confirm', a, { ...a, holdId: randomUUID(), readReceipt: '0'.repeat(32) })
    for (const [org, body] of [['b', b], ['a', a]] as const) {
      await done(MEMBER[org], 'POST', refresh(N.cont, '/continuations/confirm'), body)
      const made = await rows('SELECT tenant_id FROM integration_stock_prep_continuation WHERE tenant_id = $1 AND project_no = $2', fx.orgs[org], N.cont)
      expect(made).toHaveLength(1)
    }
  }, 300_000)

  it('POST …/refresh/executions/:executionId/recover', async () => {
    await feed(F.project({ projectNo: N.exec, orders: [{ part: 'S-001', qty: 10 }], parts: F.PARTS, boms: {} }))
    // The write of one component's row fails in the database, so each first pull ends partial.
    await fx.db.query(`CREATE FUNCTION h10pr_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.data::text LIKE '%"PART-C"%' THEN RAISE EXCEPTION 'h10pr: refused write'; END IF; RETURN NEW; END $$`)
    const unfinished: Partial<Record<Org, string>> = {}
    for (const org of ['a', 'b'] as const) {
      await createProject(org, N.exec)
      const preview = await dryRun(MEMBER[org], N.exec)
      expect(preview.status, JSON.stringify(preview.evidence ?? preview).slice(0, 1500)).toBe('ready')
      await fx.db.query('CREATE TRIGGER h10pr_fail BEFORE INSERT ON meta_records FOR EACH ROW EXECUTE FUNCTION h10pr_fail()')
      const applied = await apply(MEMBER[org], N.exec, preview.dryRunToken)
      await fx.db.query('DROP TRIGGER h10pr_fail ON meta_records')
      const found = await rows(`SELECT id, status FROM integration_stock_prep_refresh_execution
        WHERE tenant_id = $1 AND project_no = $2`, fx.orgs[org], N.exec)
      expect(found, applied.text.slice(0, 600)).toHaveLength(1)
      expect(['partial', 'failed'], applied.text.slice(0, 600)).toContain(found[0].status)
      unfinished[org] = found[0].id
    }
    const path = (id: string): string => `/executions/${id}/recover`
    const verify = { confirmProjectNo: N.exec, mode: 'verify' }
    const before = await held('a', N.exec)
    const foreign = await call('bMember', 'POST', refresh(N.exec, path(unfinished.a!)), verify)
    const unknown = await call('bMember', 'POST', refresh(N.exec, path(randomUUID())), verify)
    expect([foreign.status, foreign.code], foreign.text.slice(0, 400)).toEqual([404, 'STOCK_PREP_REFRESH_EXECUTION_NOT_FOUND'])
    expect(foreign.text).toBe(unknown.text)
    expect(await held('a', N.exec)).toEqual(before)
    for (const org of ['b', 'a'] as const) {
      const verified = await done(MEMBER[org], 'POST', refresh(N.exec, path(unfinished[org]!)), verify)
      const closed = await done(MEMBER[org], 'POST', refresh(N.exec, path(unfinished[org]!)),
        { confirmProjectNo: N.exec, mode: 'close', verifyDigest: verified.report.verifyDigest })
      expect(closed.closed).toBe(true)
      const [row] = await rows('SELECT tenant_id, status FROM integration_stock_prep_refresh_execution WHERE id = $1', unfinished[org])
      expect(row).toEqual({ tenant_id: fx.orgs[org], status: 'verified_closed' })
    }
  }, 300_000)

  it('POST /api/integration/stock-preparation/projects/:projectNo/target/pilot', async () => {
    const only = 'H10PR-AONLY'
    const shared = 'H10PR-PILOT'
    await feed(F.project({ projectNo: only, orders: [{ part: 'S-001', qty: 10 }], parts: F.PARTS, boms: {} }))
    await feed(F.project({ projectNo: shared, orders: [{ part: 'S-001', qty: 10 }], parts: F.PARTS, boms: {} }))
    // Pulled and not enabled: the enable is what is asked here.
    for (const [org, projectNo] of [['a', only], ['a', shared], ['b', shared]] as const) {
      await done(MEMBER[org], 'POST', `${ROOT}/projects/${projectNo}/target`, { purpose: 'pull' })
      await pull(org, projectNo)
    }
    const enable = (org: Org, projectNo: string): Promise<Reply> =>
      call(ADMIN[org], 'POST', `${ROOT}/projects/${projectNo}/target/pilot`, { confirmProjectNo: projectNo })
    const marked = async (org: Org, projectNo: string): Promise<boolean> => (await registration(org, projectNo)).pilot_enabled_at !== null

    // A number only `a` has: `b` is answered as for a number nobody has, and `a`'s registration does not move.
    const before = await registration('a', only)
    const foreign = await enable('b', only)
    const unknown = await enable('b', 'H10PR-NOBODY')
    expect([foreign.status, foreign.code], foreign.text).toEqual([409, 'STOCK_PREPARATION_PROJECT_ABSENT'])
    expect(foreign.text).toBe(unknown.text)
    expect(await registration('a', only)).toEqual(before)

    // Under the shared number `b` enables its own and `a`'s stays off; then `a` enables both of its own.
    const mine = await enable('b', shared)
    expect(mine.status, mine.text.slice(0, 900)).toBe(200)
    expect([await marked('b', shared), await marked('a', shared)]).toEqual([true, false])
    for (const projectNo of [shared, only]) {
      const theirs = await enable('a', projectNo)
      expect(theirs.status, theirs.text.slice(0, 900)).toBe(200)
      expect(await marked('a', projectNo)).toBe(true)
    }
  }, 300_000)
})
