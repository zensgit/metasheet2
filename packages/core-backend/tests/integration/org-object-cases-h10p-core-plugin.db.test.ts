/**
 * MO-H10-P, group `core`: the calls another plugin makes to integration-core (MX-40). They have no session: the host's
 * tenant context says whom they work for. Each is made for organization B about real objects of organization A, and then
 * by A itself. Naming A from B's context is refused for all of them (integration-core-org-doors.db.test.ts); here B names
 * itself and reaches for A's ids.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { aboutNobody } from '../org-isolation/entry-points/probes'
import { asOrg, makeFlow, pluginOf, type Flow } from '../org-isolation/object-cases/h10p-core-world'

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

interface Owned extends Flow { run: string; letter: string }

describe.skipIf(!url)('MO-H10-P object cases: integration-core (core, calls of other plugins)', () => {
  let fx: MultiOrgFixture
  let plugin: any
  let mine: Owned
  let theirs: Owned

  async function make(set: 'a' | 'b'): Promise<Owned> {
    const flow = await makeFlow(fx, set)
    const { marker } = fx.objects[set]
    const [run, letter] = [randomUUID(), randomUUID()]
    await fx.db.query(`INSERT INTO integration_runs (id, tenant_id, pipeline_id, mode, triggered_by, status, error_summary)
      VALUES ($1, $2, $3, 'manual', 'api', 'pending', $4)`, [run, fx.orgs[set], flow.pipeline, `${marker}-run`])
    await fx.db.query(`INSERT INTO integration_dead_letters (id, tenant_id, run_id, pipeline_id, source_payload, error_code, error_message)
      VALUES ($1, $2, $3, $4, '{}', 'FAILED', $5)`, [letter, fx.orgs[set], run, flow.pipeline, `${marker}-letter`])
    return { ...flow, run, letter }
  }

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    plugin = pluginOf(fx)
    mine = await make('a')
    theirs = await make('b')
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
  }, 120_000)

  /** As another plugin calls it while it works for `org`: the host's context and the named tenant agree. */
  const call = (org: string, method: string, input: object): Promise<any> =>
    asOrg(org, () => plugin.communication.call('integration-core', method, { tenantId: org, ...input }))

  /** What a call says, without the ids that the caller sent: two calls alike in this say the same. */
  async function answer(org: string, method: string, input: object): Promise<string> {
    const ids = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g
    try {
      return JSON.stringify(['ok', await call(org, method, input) ?? null]).replace(ids, '<id>')
    } catch (error: any) {
      return JSON.stringify(['refused', error?.name, error?.code ?? null, String(error?.message).replace(ids, '<id>')])
    }
  }

  const rows = async (table: string, org: string) => (await fx.db.query(`SELECT to_jsonb(t) AS row FROM ${table} t
    WHERE t.tenant_id = $1 ORDER BY t.id`, [org])).rows
  const everything = async () => {
    const state: Record<string, unknown> = {}
    for (const table of ['integration_external_systems', 'integration_pipelines', 'integration_runs', 'integration_dead_letters']) {
      state[table] = await rows(table, fx.orgs.a)
    }
    state.records = (await fx.db.query('SELECT id, version, data FROM meta_records WHERE sheet_id = ANY($1) ORDER BY id',
      [[mine.sourceSheet.sheetId, mine.targetSheet.sheetId]])).rows
    return state
  }
  const ids = (found: Array<{ id: string }>): string[] => found.map(one => one.id).sort()

  it('MX-40 plugin-api integration-core.listExternalSystems', async () => {
    const listed = await call(fx.orgs.b, 'listExternalSystems', {})
    expect(ids(listed)).toEqual([theirs.source, theirs.target].sort())
    expect(JSON.stringify(listed)).not.toContain(fx.objects.a.marker)
    expect(ids(await call(fx.orgs.a, 'listExternalSystems', {}))).toEqual([mine.source, mine.target].sort())
  })

  it('MX-40 plugin-api integration-core.listPipelines', async () => {
    for (const input of [{}, { sourceSystemId: mine.source }]) {
      const listed = await call(fx.orgs.b, 'listPipelines', input)
      expect(ids(listed)).toEqual('sourceSystemId' in input ? [] : [theirs.pipeline])
      expect(JSON.stringify(listed)).not.toContain(fx.objects.a.marker)
    }
    expect(ids(await call(fx.orgs.a, 'listPipelines', {}))).toEqual([mine.pipeline])
  })

  it('MX-40 plugin-api integration-core.listDeadLetters', async () => {
    expect(ids(await call(fx.orgs.b, 'listDeadLetters', {}))).toEqual([theirs.letter])
    for (const input of [{ pipelineId: mine.pipeline }, { runId: mine.run }]) {
      expect(await call(fx.orgs.b, 'listDeadLetters', input)).toEqual([])
      expect(ids(await call(fx.orgs.a, 'listDeadLetters', input))).toEqual([mine.letter])
    }
  })

  it('MX-40 plugin-api integration-core.getDeadLetter', async () => {
    const foreign = await answer(fx.orgs.b, 'getDeadLetter', { id: mine.letter })
    expect(foreign).toBe(await answer(fx.orgs.b, 'getDeadLetter', { id: aboutNobody(mine.letter) }))
    expect(foreign).not.toContain(fx.objects.a.marker)
    expect(await call(fx.orgs.a, 'getDeadLetter', { id: mine.letter }))
      .toMatchObject({ id: mine.letter, errorMessage: `${fx.objects.a.marker}-letter` })
  })

  it('MX-40 plugin-api integration-core.createPipelineRun', async () => {
    const before = await everything()
    const foreign = await answer(fx.orgs.b, 'createPipelineRun', { pipelineId: mine.pipeline })
    expect(foreign).toContain('refused')
    expect(foreign).toBe(await answer(fx.orgs.b, 'createPipelineRun', { pipelineId: aboutNobody(mine.pipeline) }))
    expect(await everything()).toEqual(before)
    const own = await call(fx.orgs.a, 'createPipelineRun', { pipelineId: mine.pipeline })
    expect(own).toMatchObject({ pipelineId: mine.pipeline, tenantId: fx.orgs.a })
    expect((await fx.db.query('SELECT tenant_id FROM integration_runs WHERE id = $1', [own.id])).rows).toEqual([{ tenant_id: fx.orgs.a }])
  })

  it('MX-40 plugin-api integration-core.updatePipelineRun', async () => {
    const before = await everything()
    const foreign = await answer(fx.orgs.b, 'updatePipelineRun', { id: mine.run, status: 'cancelled' })
    expect(foreign).toContain('refused')
    expect(foreign).toBe(await answer(fx.orgs.b, 'updatePipelineRun', { id: aboutNobody(mine.run), status: 'cancelled' }))
    expect(await everything()).toEqual(before)
    expect(await call(fx.orgs.a, 'updatePipelineRun', { id: mine.run, status: 'cancelled' }))
      .toMatchObject({ id: mine.run, status: 'cancelled' })
  })

  it('MX-40 plugin-api integration-core.runPipeline', async () => {
    const before = await everything()
    const foreign = await answer(fx.orgs.b, 'runPipeline', { pipelineId: mine.pipeline, dryRun: true })
    expect(foreign).toContain('refused')
    expect(foreign).toBe(await answer(fx.orgs.b, 'runPipeline', { pipelineId: aboutNobody(mine.pipeline), dryRun: true }))
    expect(await everything()).toEqual(before)
    // B runs its own, so the refusal is about whose pipeline it is. A's run reads A's record.
    for (const [set, owned] of [['b', theirs], ['a', mine]] as const) {
      const result = await call(fx.orgs[set], 'runPipeline', { pipelineId: owned.pipeline, dryRun: true })
      expect(JSON.stringify(result.preview?.records), JSON.stringify(result.preview?.errors)).toContain(`${fx.objects[set].marker}-name`)
      expect((await fx.db.query('SELECT tenant_id FROM integration_runs WHERE id = $1', [result.run.id])).rows)
        .toEqual([{ tenant_id: fx.orgs[set] }])
    }
  })

  it('MX-40 plugin-api integration-core.upsertExternalSystem', async () => {
    const system = { name: 'taken over', kind: 'metasheet:staging', role: 'source', status: 'active' }
    const reading = (sheetId: string) => ({ ...system, name: 'of B', config: { objects: { items: { sheetId, fields: ['code'] } } } })
    const before = await everything()
    // By A's id.
    expect(await answer(fx.orgs.b, 'upsertExternalSystem', { ...system, id: mine.source })).toContain('refused')
    // By A's sheet: refused as a sheet nobody has.
    const foreign = await answer(fx.orgs.b, 'upsertExternalSystem', reading(mine.sourceSheet.sheetId))
    expect(foreign).toContain('CROSS_ORG_REFERENCE')
    expect(foreign).toBe(await answer(fx.orgs.b, 'upsertExternalSystem', reading('sheet_nobody')))
    expect(await everything()).toEqual(before)
    expect((await fx.db.query("SELECT 1 FROM integration_external_systems WHERE name IN ('taken over', 'of B')")).rows).toEqual([])
    const own = await call(fx.orgs.a, 'upsertExternalSystem', { ...system, id: mine.source, name: 'renamed by its owner' })
    expect(own).toMatchObject({ id: mine.source, name: 'renamed by its owner' })
    expect((await fx.db.query('SELECT name, tenant_id FROM integration_external_systems WHERE id = $1', [mine.source])).rows)
      .toEqual([{ name: 'renamed by its owner', tenant_id: fx.orgs.a }])
  })

  it('MX-40 plugin-api integration-core.upsertPipeline', async () => {
    const pipeline = (owned: Owned, extra: object) => ({
      name: 'taken over', sourceSystemId: owned.source, sourceObject: owned.sourceSheet.objectId, targetSystemId: owned.target,
      targetObject: owned.targetSheet.objectId, mode: 'manual', status: 'active',
      fieldMappings: [{ sourceField: 'code', targetField: 'code' }], ...extra,
    })
    const before = await everything()
    // Over A's systems: refused as systems nobody has.
    const foreign = await answer(fx.orgs.b, 'upsertPipeline', pipeline(mine, {}))
    expect(foreign).toContain('CROSS_ORG_REFERENCE')
    const nobody = { ...mine, source: aboutNobody(mine.source), target: aboutNobody(mine.target) }
    expect(foreign).toBe(await answer(fx.orgs.b, 'upsertPipeline', pipeline(nobody, {})))
    // By A's id, over B's own systems.
    expect(await answer(fx.orgs.b, 'upsertPipeline', pipeline(theirs, { id: mine.pipeline }))).toContain('refused')
    expect(await everything()).toEqual(before)
    expect((await fx.db.query("SELECT 1 FROM integration_pipelines WHERE name = 'taken over'")).rows).toEqual([])
    const own = await call(fx.orgs.a, 'upsertPipeline', pipeline(mine, { id: mine.pipeline, name: 'renamed by its owner' }))
    expect(own).toMatchObject({ id: mine.pipeline, name: 'renamed by its owner' })
    expect((await fx.db.query('SELECT name, tenant_id FROM integration_pipelines WHERE id = $1', [mine.pipeline])).rows)
      .toEqual([{ name: 'renamed by its owner', tenant_id: fx.orgs.a }])
  })

  // What a pipeline, a reconciliation and the shortage report ask before they read a sheet for a person.
  it('the host\'s sheet read authority answers for the organization the work is for, and for no other', async () => {
    const { a, b } = fx.orgs
    const sheet = fx.objects.a.ids.sheet!
    const ask = (actor: 'aMember' | 'bAdmin'): Promise<unknown> =>
      plugin.services.multitableSheetReadAuthority.authorize({ userId: fx.users[actor], sheetId: sheet })
    expect(await asOrg(a, () => ask('aMember'))).toMatchObject({ readableFieldIds: expect.any(Array) })
    expect(await asOrg(b, () => ask('bAdmin'))).toBeNull()
    expect(await asOrg(b, () => ask('aMember'))).toBeNull()
    expect(await ask('aMember')).toBeNull()
  })

  it('MX-40 plugin-api integration-core.installStaging', async () => {
    const { a, b } = fx.orgs
    const project = (org: string) => `${org}:integration-core`
    const ofA = fx.objects.a.ids.base!
    const inBase = async () => (await fx.db.query('SELECT id FROM meta_sheets WHERE base_id = $1 ORDER BY id', [ofA])).rows
    const registered = async (org: string) => (await fx.db.query(`SELECT 1 FROM plugin_multitable_object_registry
      WHERE project_id = $1 AND object_id = 'plm_raw_items'`, [project(org)])).rows
    const install = (org: string, input: object) =>
      asOrg(org, () => plugin.communication.call('integration-core', 'installStaging', { projectId: project(org), ...input }))
    const before = await inBase()
    expect(await registered(a)).toEqual([])
    // B asks for its staging tables inside a base of A.
    await expect(install(b, { baseId: ofA })).rejects.toMatchObject({ code: 'STAGING_INSTALL_EMPTY' })
    expect(await inBase()).toEqual(before)
    const theirsMade = await install(b, {}) as { projectId: string }
    expect(theirsMade.projectId).toBe(project(b))
    expect(await registered(b)).toHaveLength(1)
    expect(await registered(a)).toEqual([])
    expect(await inBase()).toEqual(before)
    const own = await install(a, { baseId: ofA }) as { projectId: string }
    expect(own.projectId).toBe(project(a))
    expect(await registered(a)).toHaveLength(1)
    expect((await inBase()).length).toBeGreaterThan(before.length)
  }, 300_000)
})
