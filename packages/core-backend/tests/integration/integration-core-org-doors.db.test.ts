import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { concretePath } from '../org-isolation/entry-points/gate'
import { injectOrg, writeRequest } from '../org-isolation/entry-points/probes'
import { entryRows, type EntryRow } from '../org-isolation/entry-points/rows'
import { BY_ID, BY_PROJECT_NO, LISTS, PROJECT_NO_ANSWERS, REFERENCE_WRITES, UNWRITTEN } from '../org-isolation/manifests/integration-object-cases'
import { HARD_RULE_SPEC, readScanCatalog, runHardRuleCheck } from '../../src/org/hard-rule-scanner'
import { HARD_RULE_VECTORS } from '../../src/org/hard-rule-vectors'
import type { PluginContext } from '../../src/types/plugin'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

const ACTION = 'plm.stock-preparation.pull-bom.v1'
const UNKNOWN = '00000000-0000-4000-8000-000000000000'

describe.skipIf(!url)('integration and stock preparation organization boundaries', () => {
  let fx: MultiOrgFixture
  let plugin: PluginContext
  /** Set by the after-sales case: the objects it made for A. */
  let afterSales: Record<string, string> = {}
  let afterSalesAgain: Record<string, string> = {}
  const root = '/api/integration'
  /** In the names of objects of A and nowhere else. */
  const marker = 'Existing at A'
  const pipeline = {
    name: 'Sync', sourceSystemId: 'src', sourceObject: 'items', targetSystemId: 'dst', targetObject: 'items',
    mode: 'manual', status: 'active', fieldMappings: [{ sourceField: 'code', targetField: 'code' }],
  }
  const ensure = (tenant: string, id: string, baseId?: string) =>
    plugin.api.multitable!.provisioning.ensureObject({
      projectId: tenant + ':integration-core', baseId, descriptor: { id, name: id, fields: [{ id: 'code', name: 'code', type: 'string' }] },
    })
  const http = (family: string) => entryRows().filter(row => row.family === family && row.kind !== 'non-http')
  const ask = (actor: ActorKey, row: EntryRow, path: string, body: object, extra: Record<string, string> = {}) => {
    const { method, headers } = writeRequest(row)
    return fx.call(actor, method, path, { headers: { ...headers, ...extra }, body: method === 'GET' ? undefined : body })
  }
  const methods = (api: string) => entryRows().flatMap(({ key }) => key.startsWith(`plugin-api ${api}.`) ? [key.slice(`plugin-api ${api}.`.length)] : [])

  beforeAll(async () => {
    vi.stubEnv('MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED', undefined)
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    // One target for the whole deployment, used while project sheets are off. The sheet is one of A.
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON', JSON.stringify([{
      actionId: ACTION, source: { externalSystemId: 'plm', kind: 'data-source:sql-readonly' },
      target: { sheetId: 'deployment', objectId: 'deployment' },
    }]))
    fx = await createMultiOrgFixture(url!)
    plugin = fx.pluginContext('plugin-integration-core')
    const a = await ensure(fx.orgs.a, 'source')
    const b = await ensure(fx.orgs.b, 'source')
    const target = await ensure(fx.orgs.a, 'target')
    await fx.db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ('deployment', $1, 'deployment')", [target.sheet.baseId])
    for (const [id, role, sheet] of [['src', 'source', b], ['local', 'source', a], ['dst', 'target', target], ['other', 'target', b]] as const) {
      await fx.db.query(`INSERT INTO integration_external_systems (id, tenant_id, name, kind, role, config, status)
        VALUES ($1, $2, $3, $4, $5, $6, 'active')`, [id, fx.orgs.a, `${marker} ${id}`, role === 'source' ? 'metasheet:staging' : 'metasheet:multitable',
        role, { objects: { items: { sheetId: sheet.sheet.id, fields: ['code'] } } }])
    }
    await fx.db.query(`INSERT INTO integration_pipelines
      (id, tenant_id, name, source_system_id, source_object, target_system_id, target_object, status, created_by)
      VALUES ('old', $1, $3, 'src', 'items', 'dst', 'items', 'active', $2)`, [fx.orgs.a, fx.users.aAdmin, marker])
    await fx.db.query(`INSERT INTO integration_field_mappings (id, pipeline_id, source_field, target_field)
      VALUES ('mapping', 'old', 'code', 'code')`)
    await fx.db.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id)
      VALUES ('wrong', $1, 'WRONG', $2, 'source'), ('right', $1, 'RIGHT', $3, 'source')`, [fx.orgs.a, b.sheet.id, a.sheet.id])
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
  }, 120_000)

  it('binds integration routes to the verified session even with the staged switch off', async () => {
    for (const actor of ['bMember', 'bAdmin'] as const) {
      const read = await fx.call(actor, 'GET', root + '/pipelines?tenantId=' + fx.orgs.a)
      expect(read).toMatchObject({ status: 403, code: 'TENANT_MISMATCH' })
      const write = await fx.call(actor, 'POST', root + '/pipelines?tenantId=' + fx.orgs.a, { body: { ...pipeline, tenantId: fx.orgs.b } })
      expect(write).toMatchObject({ status: 403, code: 'TENANT_MISMATCH' })
      const own = await fx.call(actor, 'GET', root + '/pipelines')
      expect(own.status).toBe(200)
      expect(own.text).not.toContain(marker)
    }
    expect((await fx.call('aMember', 'GET', root + '/pipelines')).text).toContain(marker)
  })

  it('refuses another organization named in any integration request', async () => {
    const { a, b } = fx.orgs
    const staging = (tenantId: string) => tenantId + ':integration-core'
    for (const row of http('MX-40')) {
      const path = concretePath(row.path!)
      const named = async (actor: ActorKey, fields: Record<string, string>) => {
        const reply = row.method === 'GET' || row.method === 'DELETE'
          ? await ask(actor, row, `${path}?${new URLSearchParams(fields)}`, {})
          : await ask(actor, row, path, fields)
        return [reply.status, reply.code]
      }
      for (const actor of ['bMember', 'bAdmin'] as const) {
        for (const foreign of [{ tenantId: a }, { tenantId: 'unknown' }, { projectId: staging(a) }, { projectId: staging('unknown') }]) {
          expect.soft(await named(actor, foreign), `${actor} ${row.key} ${Object.keys(foreign)}`).toEqual([403, 'TENANT_MISMATCH'])
        }
      }
      expect.soft(await named('bMember', { tenantId: b, projectId: staging(b) }), row.key).not.toContain('TENANT_MISMATCH')
    }
  }, 600_000)

  it('rejects a foreign source or target before saving a pipeline', async () => {
    for (const body of [pipeline, { ...pipeline, sourceSystemId: 'local', targetSystemId: 'other' }]) {
      const reply = await fx.call('aAdmin', 'POST', root + '/pipelines', { body })
      expect.soft([reply.status, reply.code], reply.text).toEqual([422, 'CROSS_ORG_REFERENCE'])
    }
    expect((await fx.db.query("SELECT id FROM integration_pipelines WHERE name = 'Sync'")).rows).toEqual([])
    const own = await fx.call('aAdmin', 'POST', root + '/pipelines', { body: { ...pipeline, name: 'Local', sourceSystemId: 'local' } })
    expect(own.status, own.text).toBe(201)
  })

  it('switches a system with a foreign sheet off but does not store its configuration again', async () => {
    const saved = async () => (await fx.db.query("SELECT status, config FROM integration_external_systems WHERE id = 'other'")).rows[0]
    const { config } = await saved()
    const save = (body: object) => fx.call('aAdmin', 'POST', root + '/external-systems', {
      body: { id: 'other', name: `${marker} other`, kind: 'metasheet:multitable', role: 'target', ...body },
    })
    const refused = await save({ config: { ...config, note: 'changed' }, status: 'inactive' })
    expect([refused.status, refused.code], refused.text).toEqual([422, 'CROSS_ORG_REFERENCE'])
    expect(await saved()).toEqual({ status: 'active', config })
    const off = await save({ status: 'inactive' })
    expect(off.status, off.text).toBe(201)
    expect(await saved()).toEqual({ status: 'inactive', config })
    expect((await save({ status: 'active' })).status).toBe(201)
  })

  it('checks the sheet before object and schema discovery', async () => {
    for (const suffix of ['objects', 'schema?object=items']) {
      for (const id of ['src', 'other']) {
        const reply = await fx.call('aAdmin', 'GET', root + '/external-systems/' + id + '/' + suffix)
        expect.soft([reply.status, reply.code], reply.text).toEqual([422, 'CROSS_ORG_REFERENCE'])
      }
      expect((await fx.call('aAdmin', 'GET', root + '/external-systems/local/' + suffix)).status).toBe(200)
    }
  })

  it.each(['dry-run', 'run'])('rejects a saved cross-organization pipeline before %s', async action => {
    const runs = async () => (await fx.db.query("SELECT id FROM integration_runs WHERE pipeline_id = 'old'")).rows
    const before = await runs()
    const reply = await fx.call('aAdmin', 'POST', root + '/pipelines/old/' + action, { body: {} })
    expect([reply.status, reply.code], reply.text).toEqual([422, 'CROSS_ORG_REFERENCE'])
    expect(await runs()).toEqual(before)
  })

  it('checks the job organization without a session and rejects an inactive organization', async () => {
    const authority = plugin.services.multitableSheetOrgAuthority!
    const sheetIds = [fx.objects.a.ids.sheet!]
    for (const tenantId of [fx.orgs.b, '', 'unknown', fx.orgs.c]) {
      await expect(authority.assertSheetsInOrganization({ tenantId, sheetIds: tenantId === fx.orgs.b ? sheetIds : [] }))
        .rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
    }
    await authority.assertSheetsInOrganization({ tenantId: fx.orgs.a, sheetIds })
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    await expect(tenantContext.runAsync(fx.orgs.b, () => authority.assertSheetsInOrganization({ tenantId: fx.orgs.a, sheetIds })))
      .rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
  })

  it('keeps the name of a sheet that is gone in a stored setting and accepts no other sheet that is not of the organization', async () => {
    const authority = plugin.services.multitableSheetOrgAuthority!
    const own = fx.objects.a.ids.sheet!
    await fx.db.query("INSERT INTO meta_sheets (id, name) VALUES ('without-base', 'without-base')")
    const work = { tenantId: fx.orgs.a, sheetIds: [own, 'gone'] }
    await authority.assertSheetsInOrganization({ ...work, storedSheetIds: ['gone'] })
    await expect(authority.assertSheetsInOrganization(work)).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
    for (const foreign of [fx.objects.b.ids.sheet!, 'without-base']) {
      const sheetIds = [...work.sheetIds, foreign]
      await expect(authority.assertSheetsInOrganization({ ...work, sheetIds, storedSheetIds: sheetIds }), foreign)
        .rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
    }
    expect(await authority.sheetsInOrganization({ tenantId: fx.orgs.a, sheetIds: [own, 'gone', 'without-base'] })).toEqual([own])
  })

  it('answers for a new setting alike whether the sheet it names is of another organization or nobody\'s', async () => {
    const { getObjectSheetId } = await import('../../src/multitable/provisioning')
    // The id of a plugin table follows from the organization and the name of the table.
    const project = fx.orgs.b + ':integration-core'
    const [made, notMade] = [getObjectSheetId(project, 'source'), getObjectSheetId(project, 'not-made')]
    expect((await fx.db.query('SELECT id FROM meta_sheets WHERE id = ANY($1)', [[made, notMade]])).rows).toEqual([{ id: made }])
    const system = (id: string, sheetId: string) => fx.call('aAdmin', 'POST', root + '/external-systems', { body: {
      id, name: id, kind: 'metasheet:staging', role: 'source', status: 'active', config: { objects: { items: { sheetId, fields: ['code'] } } },
    } })
    const connect = (body: object) => fx.call('aAdmin', 'POST', root + '/pipelines', { body: { ...pipeline, sourceSystemId: 'local', ...body } })
    for (const sheetId of [made, notMade]) {
      for (const reply of [await system('new', sheetId), await connect({ name: 'New', stagingSheetId: sheetId })]) {
        expect.soft([reply.status, reply.code], reply.text).toEqual([422, 'CROSS_ORG_REFERENCE'])
      }
    }
    expect((await fx.db.query("SELECT id FROM integration_external_systems WHERE id = 'new'")).rows).toEqual([])
    expect((await fx.db.query("SELECT id FROM integration_pipelines WHERE name = 'New'")).rows).toEqual([])

    // What is stored stays usable after its sheets are gone: the one of the system and the one of the pipeline.
    const [sheet, staging] = [(await ensure(fx.orgs.a, 'short-lived')).sheet, (await ensure(fx.orgs.a, 'short-lived-staging')).sheet]
    expect((await system('gone', sheet.id)).status).toBe(201)
    const both = { name: 'Gone', sourceSystemId: 'gone', stagingSheetId: staging.id }
    const stored = await connect(both)
    expect(stored.status, stored.text).toBe(201)
    await fx.db.query('DELETE FROM meta_sheets WHERE id = ANY($1)', [[sheet.id, staging.id]])
    for (const reply of [
      await system('gone', sheet.id),
      await connect(both),
      await connect({ name: 'Gone too', sourceSystemId: 'gone' }),
    ]) expect.soft(reply.status, reply.text).toBe(201)
    const objects = await fx.call('aAdmin', 'GET', root + '/external-systems/gone/objects')
    expect.soft(objects.status, objects.text).toBe(200)
    // The run starts and ends at the reader, which finds no sheet.
    const run = await fx.call('aAdmin', 'POST', `${root}/pipelines/${stored.data.data.id}/dry-run`, { body: {} })
    expect.soft([run.status, run.data.error?.message], run.text).toEqual([422, 'pipeline run failed'])
    expect((await system('gone', notMade)).code).toBe('CROSS_ORG_REFERENCE')
    expect((await connect({ name: 'Gone', sourceSystemId: 'gone', stagingSheetId: notMade })).code).toBe('CROSS_ORG_REFERENCE')
  })

  it('checks sheets on the connection of the open plugin transaction, so a full pool cannot wait for itself', async () => {
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const pool = poolManager.get()
    const { max } = pool.getInternalPool().options
    const authority = plugin.services.multitableSheetOrgAuthority!
    const work = { tenantId: fx.orgs.a, sheetIds: [fx.objects.a.ids.sheet!] }
    let open = 0
    let ended!: () => void
    const end = new Promise<void>(resolve => { ended = resolve })
    let later!: Promise<string[]>
    let everyoneIn!: () => void
    const full = new Promise<void>(resolve => { everyoneIn = resolve })
    const answers = await Promise.all(Array.from({ length: max! }, () => plugin.api.database.transaction(async () => {
      later ??= end.then(() => authority.sheetsInOrganization(work))
      if (++open === max) everyoneIn()
      await full
      await authority.assertSheetsInOrganization(work)
      return authority.sheetsInOrganization(work)
    })))
    expect(answers).toEqual(answers.map(() => work.sheetIds))
    // What a transaction left behind asks the pool again.
    const asked = vi.spyOn(pool, 'query')
    ended()
    expect(await later).toEqual(work.sheetIds)
    expect(asked.mock.calls.some(([, params]) => JSON.stringify(params ?? []).includes(work.sheetIds[0]!))).toBe(true)
    asked.mockRestore()
  }, 60_000)

  it('uses the organization default for new plugin tables and preserves an existing project base', async () => {
    const created = await ensure(fx.orgs.b, 'new')
    expect((await fx.db.query('SELECT org_id, is_org_default FROM meta_bases WHERE id=$1', [created.sheet.baseId])).rows)
      .toEqual([{ org_id: fx.orgs.b, is_org_default: true }])
    const legacy = await ensure(fx.orgs.b, 'legacy', fx.objects.b.ids.base)
    expect(legacy.sheet.baseId).toBe(fx.objects.b.ids.base)
    expect((await ensure(fx.orgs.b, 'legacy')).sheet.baseId).toBe(legacy.sheet.baseId)
    await expect(ensure(fx.orgs.b, 'wrong', fx.objects.a.ids.base)).rejects.toThrow()
  })

  it('omits a mismatched project registration and counts it in the scan', async () => {
    const list = await fx.call('aMember', 'GET', root + '/stock-preparation/project-targets')
    expect(list.status, list.text).toBe(200)
    expect(list.text).toContain('RIGHT')
    expect.soft(list.text).not.toContain('WRONG')
    const read = await fx.call('aMember', 'GET', root + '/stock-preparation/projects/WRONG/target')
    expect.soft(read.data?.data?.status, read.text).toBe('absent')
    const { readManualRowsProjectTarget } = await import('../../src/multitable/stock-preparation-manual-rows-gate')
    const { rows } = await fx.db.query("SELECT sheet_id FROM integration_stock_prep_project_target WHERE id='wrong'")
    expect.soft(await readManualRowsProjectTarget(fx.db.query.bind(fx.db), rows[0].sheet_id)).toMatchObject({ kind: 'absent' })
    await scan('x:integration_stock_prep_project_target.sheet_id', 1)
  })

  it('refuses to provision over a registration that does not count, and says how many there are', async () => {
    const root_ = root + '/stock-preparation'
    const registry = async () => (await fx.db.query(`SELECT id, project_no, sheet_id FROM integration_stock_prep_project_target
      WHERE tenant_id = $1 ORDER BY id`, [fx.orgs.a])).rows
    const sheets = async () => (await fx.db.query('SELECT id FROM meta_sheets ORDER BY id')).rows
    const before = [await registry(), await sheets()]
    const list = await fx.call('aMember', 'GET', root_ + '/project-targets')
    expect(list.data.data, list.text).toMatchObject({ count: 1, unusableCount: 1 })
    const created = await fx.call('aAdmin', 'POST', root_ + '/projects/WRONG/target', { body: {} })
    expect([created.status, created.code], created.text).toEqual([409, 'STOCK_PREPARATION_PROJECT_TARGET_UNUSABLE'])
    expect([await registry(), await sheets()]).toEqual(before)
  })

  it('binds a data source of its own organization only: created, updated, kept and in compatibility mode', async () => {
    const make = async (actor: ActorKey, name: string): Promise<string> => {
      const made = await fx.call(actor, 'POST', '/api/data-sources', {
        body: { id: 'ds-h10-' + name, name: 'h10-' + name, type: 'postgres', connection: { host: '127.0.0.1', port: 1, database: name } },
      })
      expect(made.status, made.text).toBeLessThan(300)
      return made.data.data?.id ?? made.data.id
    }
    const own = await make('aAdmin', 'own')
    const foreign = await make('bAdmin', 'foreign')
    const save = (actor: ActorKey, body: object) => fx.call(actor, 'POST', root + '/external-systems', {
      body: { name: 'Bound', kind: 'data-source:sql-write-gated', role: 'target', ...body },
    })
    const stored = async () => (await fx.db.query(`SELECT id, status, config FROM integration_external_systems
      WHERE tenant_id = $1 AND kind = 'data-source:sql-write-gated' ORDER BY id`, [fx.orgs.a])).rows
    const answer = (reply: Reply) => [reply.status, reply.code, reply.text]

    // Created: another organization's source is refused as one that nobody has, and nothing is stored.
    const missing = await save('aAdmin', { config: { dataSourceId: 'ds-h10-nobody' } })
    const other = await save('aAdmin', { config: { dataSourceId: foreign } })
    expect([missing.status, missing.code], missing.text).toEqual([422, 'CROSS_ORG_REFERENCE'])
    expect(answer(other)).toEqual(answer(missing))
    expect(await stored()).toEqual([])
    const bound = await save('aAdmin', { id: 'bound', config: { dataSourceId: own } })
    expect(bound.status, bound.text).toBe(201)

    // Updated: the same refusal, and the row stays as it was.
    const before = await stored()
    expect(answer(await save('aAdmin', { id: 'bound', config: { dataSourceId: foreign } }))).toEqual(answer(missing))
    expect(await stored()).toEqual(before)

    // Kept: a stored pointer that is not the tenant's is not stored again, though the row can still be switched off.
    await fx.db.query(`UPDATE integration_external_systems SET config = config || jsonb_build_object('dataSourceId', $1::text)
      WHERE id = 'bound'`, [foreign])
    const moved = await stored()
    expect(answer(await save('aAdmin', { id: 'bound', config: { note: 'changed' } }))).toEqual(answer(missing))
    expect(await stored()).toEqual(moved)
    const off = await save('aAdmin', { id: 'bound', status: 'inactive' })
    expect(off.status, off.text).toBe(201)
    expect((await stored())[0]).toMatchObject({ status: 'inactive', config: moved[0].config })
    await fx.db.query(`UPDATE integration_external_systems SET config = config || jsonb_build_object('dataSourceId', $1::text)
      WHERE id = 'bound'`, [own])
    const kept = await save('aAdmin', { id: 'bound', config: { note: 'changed' } })
    expect(kept.status, kept.text).toBe(201)
    expect((await stored())[0].config).toMatchObject({ dataSourceId: own, note: 'changed' })

    // Compatibility mode asks who owns the source and nothing about organizations.
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    try {
      const unowned = await save('aAdmin', { id: 'bound', config: { dataSourceId: foreign } })
      expect(unowned.status, unowned.text).toBeGreaterThanOrEqual(400)
      expect(unowned.code).not.toBe('CROSS_ORG_REFERENCE')
      expect((await save('aAdmin', { id: 'bound', config: { dataSourceId: own } })).status).toBe(201)
    } finally {
      vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    }
    await fx.db.query("DELETE FROM integration_external_systems WHERE id = 'bound'")
  })

  it('serves the deployment-wide stock preparation target only to the organization of its sheet', async () => {
    const path = `${root}/table-actions/${ACTION}/conflict-policies`
    const fingerprint = 'sha16:0123456789abcdef'
    const policies = [{ fingerprint, policy: 'source_correction_required' }]
    const count = async () => (await fx.call('aMember', 'GET', path)).data?.data?.policyCount
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', undefined)
    try {
      const saved = await fx.call('aAdmin', 'PUT', path, { body: { policies } })
      expect(saved.status, saved.text).toBe(200)
      expect(await count()).toBe(1)
      for (const [actor, method, body] of [
        ['bMember', 'GET', undefined], ['bAdmin', 'GET', undefined],
        ['bAdmin', 'PUT', { policies }], ['bAdmin', 'DELETE', { fingerprints: [fingerprint] }],
      ] as const) {
        const reply = await fx.call(actor, method, path, { body })
        expect.soft([reply.status, reply.code], `${actor} ${method} ${reply.text}`).toEqual([422, 'CROSS_ORG_REFERENCE'])
      }
      expect(await count()).toBe(1)
      // Without a sheet the target is nobody's, and what is stored for it is shown to nobody.
      await fx.db.query("UPDATE meta_sheets SET id = 'set-aside' WHERE id = 'deployment'")
      for (const actor of ['aMember', 'bMember'] as const) {
        const reply = await fx.call(actor, 'GET', path)
        expect.soft([reply.status, reply.code], `${actor} ${reply.text}`).toEqual([422, 'CROSS_ORG_REFERENCE'])
      }
      await fx.db.query("UPDATE meta_sheets SET id = 'deployment' WHERE id = 'set-aside'")
      expect((await fx.call('aAdmin', 'DELETE', path, { body: { fingerprints: [fingerprint] } })).status).toBe(200)
      expect(await count()).toBe(0)
    } finally {
      vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    }
  })

  it('answers for a sheet or an approval of another organization as for unknown ones on the hand-over routes', async () => {
    const { sheet, record, approval } = fx.objects.a.ids
    const request = async (actor: ActorKey, row: EntryRow, ids: Record<string, string | undefined>) => {
      const reply = await ask(actor, row, concretePath(row.path!, name => ids[name] ?? UNKNOWN), {})
      return [reply.status, reply.code, reply.text]
    }
    const own = { sheetId: sheet, recordId: record, instanceId: approval }
    // The history route refuses an empty body before it looks at the sheet, so this says nothing about it: it is owed.
    const rows = http('MX-21').filter(row => row.path!.includes('/stock-prep-') && !row.path!.endsWith('/stock-prep-fill-history'))
    expect(rows).toHaveLength(22)
    // An approval of a hand-over is bound to the organization of its instance.
    const linked = await fx.db.query(`UPDATE approval_instances SET metadata = metadata || '{"stockPreparationFlowId": "flow"}'
      WHERE id = $1 RETURNING org_id`, [approval])
    expect(linked.rows).toEqual([{ org_id: fx.orgs.a }])
    for (const row of rows) {
      for (const actor of ['bMember', 'bAdmin'] as const) {
        expect.soft(await request(actor, row, own), `${actor} ${row.key}`)
          .toEqual(await request(actor, row, { sheetId: 'unknown', recordId: 'unknown' }))
      }
      expect.soft((await request('aMember', row, own))[0], row.key).not.toBe(403)
    }
    const context = rows.find(row => row.path!.includes('stock-prep-flow-context'))!
    expect(await request('aMember', context, own)).toEqual([200, undefined, '{"ok":true,"data":null}'])
    // Any other approval is not one of these routes', also for an administrator who may read it elsewhere.
    await fx.db.query("UPDATE approval_instances SET metadata = metadata - 'stockPreparationFlowId' WHERE id = $1", [approval])
    for (const actor of ['aAdmin', 'bMember', 'bAdmin'] as const) {
      expect(await request(actor, context, own)).toEqual(await request(actor, context, {}))
    }
  }, 300_000)

  async function scan(id: string, violations: number) {
    const query = fx.db.query.bind(fx.db)
    const catalog = await readScanCatalog(query)
    const check = HARD_RULE_SPEC.checks.find(c => c.id === id)!
    expect(await runHardRuleCheck(query, HARD_RULE_SPEC, catalog, check)).toMatchObject({ state: 'ran', counts: { violations, dangling: 0, unresolved: 0 } })
  }

  it('reports pipeline children under the pipeline vector and counts a run with a different tenant', async () => {
    await fx.db.query(`INSERT INTO integration_runs (id, tenant_id, pipeline_id, mode, triggered_by)
      VALUES ('misplaced', $1, 'old', 'manual', 'api')`, [fx.orgs.b])
    try {
      for (const table of ['runs', 'schedules', 'watermarks', 'field_mappings', 'dead_letters']) {
        const id = 'x:integration_' + table + '.pipeline_id'
        await scan(id, table === 'runs' ? 1 : 0)
        expect.soft(JSON.stringify(HARD_RULE_VECTORS['V-40'])).toContain(id)
      }
    } finally {
      await fx.db.query("DELETE FROM integration_runs WHERE id='misplaced'")
    }
  })

  it('keeps after-sales requests inside the session organization whatever they name', async () => {
    const { a, b } = fx.orgs
    const prefix = '/api/after-sales'
    const fields = (text: string) => ({
      templateId: 'after-sales-default', mode: 'reinstall', ticketNo: text, title: text, name: text, customerCode: text, customerName: text,
      partNo: text, assetCode: text, dueAt: '2026-01-01', scheduledAt: '2026-01-01', refundAmount: 1, followUpOwner: fx.users.bMember,
      ticket: { id: 'ticket', ticketNo: text, title: text, priority: 'normal', source: 'web', refundAmount: 1 },
      followUp: { id: 'follow-up', owner: fx.users.bMember, ticketNo: text, customerName: text, dueAt: '2026-01-01' },
    })
    // Whoever creates a field may choose its id, here the name of a field that the template uses in one of its views.
    const chosen = await fx.call('aAdmin', 'POST', '/api/multitable/fields', { body: { id: 'status', sheetId: fx.objects.a.ids.sheet, name: 'Status' } })
    expect(chosen.status, chosen.text).toBe(201)
    for (const actor of ['aAdmin', 'bAdmin'] as const) {
      const installed = await fx.call(actor, 'POST', prefix + '/projects/install', { body: { templateId: 'after-sales-default' } })
      expect(installed.status, installed.text).toBe(200)
    }
    const own: Record<string, string> = {}
    for (const [id, kind] of Object.entries({
      ticketId: 'tickets', customerId: 'customers', followUpId: 'follow-ups', installedAssetId: 'installed-assets',
      partItemId: 'parts', serviceRecordId: 'service-records',
    })) {
      const made = await fx.call('aMember', 'POST', `${prefix}/${kind}`, { body: fields(marker) })
      expect(made.status, made.text).toBe(201)
      own[id] = Object.values<any>(made.data.data).find(value => value?.id).id
    }
    const stored = async () => (await fx.db.query(`SELECT r.id, r.data, r.version FROM meta_records r
      JOIN plugin_multitable_object_registry o ON o.sheet_id = r.sheet_id WHERE o.project_id = $1 ORDER BY r.id`, [a + ':after-sales'])).rows
    const before = await stored()
    expect(before).toHaveLength(6)
    afterSales = own
    for (const row of http('MX-42')) {
      for (const actor of ['bMember', 'bAdmin'] as const) {
        const plain = await ask(actor, row, concretePath(row.path!), fields('of B'))
        const named = injectOrg({ url: concretePath(row.path!, name => own[name]!), byId: true, closedQuery: false }, a)
        const reply = await ask(actor, row, named.url, { ...fields('of B'), tenantId: a, orgId: a, projectId: a + ':after-sales' }, named.headers)
        expect.soft([reply.status, reply.code], `${actor} ${row.key} ${reply.text}`).toEqual([plain.status, plain.code])
        expect.soft(reply.text, `${actor} ${row.key}`).not.toContain(marker)
        expect.soft(reply.data?.data?.projectId ?? b + ':after-sales', `${actor} ${row.key}`).toBe(b + ':after-sales')
      }
    }
    expect(await stored()).toEqual(before)
    expect((await fx.call('aMember', 'GET', prefix + '/tickets')).text).toContain(marker)
    for (const [id, kind] of Object.entries({
      ticketId: 'tickets', customerId: 'customers', followUpId: 'follow-ups', installedAssetId: 'installed-assets',
      partItemId: 'parts', serviceRecordId: 'service-records',
    })) {
      const made = await fx.call('aMember', 'POST', `${prefix}/${kind}`, { body: fields(marker + ' again') })
      expect(made.status, made.text).toBe(201)
      afterSalesAgain[id] = Object.values<any>(made.data.data).find(value => value?.id).id
    }
    // The event of a refund request reaches the workflow of its own organization.
    const ticket = `${prefix}/tickets/${own.ticketId}`
    const requested = await fx.call('aMember', 'POST', ticket + '/refund-request', { body: { refundAmount: 5 } })
    expect(requested.status, requested.text).toBeLessThan(300)
    await vi.waitFor(async () => {
      expect((await fx.call('aMember', 'GET', ticket + '/refund-approval')).text).toContain('"status":"pending"')
    }, { timeout: 20_000, interval: 500 })
    const refund = async (id: string) => {
      const reply = await fx.call('bAdmin', 'GET', `${prefix}/tickets/${id}/refund-approval`)
      return [reply.status, reply.code, reply.text.replaceAll(id, '*')]
    }
    expect(await refund(own.ticketId!)).toEqual(await refund(UNKNOWN))
  }, 900_000)

  it('binds after-sales calls from another plugin to the host tenant', async () => {
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const { a, b, c } = fx.orgs
    const refused = { code: 'VALIDATION_ERROR' }
    for (const method of methods('after-sales')) {
      for (const named of [{ tenantId: a }, { projectId: a + ':after-sales' }]) {
        await expect(tenantContext.runAsync(b, () => plugin.communication.call('after-sales', method, named)), method).rejects.toMatchObject(refused)
      }
    }
    const call = (tenantId: string) => plugin.communication.call('after-sales', 'emitTicketCreated', {
      tenantId, ticket: { id: 'ticket', ticketNo: 'TK-1', title: 'Test', priority: 'high', source: 'phone' },
    })
    await expect(call(b)).rejects.toMatchObject(refused)
    const heard: unknown[] = []
    const listener = plugin.api.events.on('ticket.created', event => { heard.push(event) }) as unknown as string
    try {
      await expect(tenantContext.runAsync(b, () => call(b))).resolves.toMatchObject({ accepted: true })
      expect(heard).toHaveLength(1)
      // `c` is suspended: only the host says so to these calls, and nothing happens for it.
      await expect.soft(tenantContext.runAsync(c, () => call(c))).rejects.toMatchObject(refused)
      expect.soft(heard).toHaveLength(1)
    } finally {
      plugin.api.events.off(listener)
    }
  })

  it('binds refund approvals to the organization of the caller', async () => {
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const { a, b } = fx.orgs
    const bridge = (org: string | null, method: string, input: object | string): Promise<any> => {
      const run = () => plugin.communication.call('after-sales-approval-bridge', method, input)
      return org ? tenantContext.runAsync(org, run) : run()
    }
    const command = (org: string) => ({
      bridge: 'after-sales-refund', topic: 'after-sales.approval.pending', title: 'Refund', businessKey: 'refund', requester: { id: fx.users.aMember },
      subject: { projectId: org + ':after-sales', ticketId: 'refund-ticket', ticketNo: 'TK-9', title: 'Refund', refundAmount: 1 },
    })
    for (const org of [b, null]) {
      await expect(bridge(org, 'submitRefundApproval', command(a))).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
    }
    expect((await fx.db.query("SELECT id FROM approval_instances WHERE business_key = 'refund'")).rows).toEqual([])
    const { approvalId } = await bridge(a, 'submitRefundApproval', command(a))
    // One string finds an approval by its id, its business key or its ticket, among those of the caller's organization.
    for (const value of [approvalId, 'refund', 'refund-ticket']) {
      for (const org of [b, null]) expect.soft(await bridge(org, 'getRefundApproval', value), value).toBeNull()
      expect.soft(await bridge(a, 'getRefundApproval', value), value).toMatchObject({ id: approvalId })
    }
    for (const input of [{ approvalId }, { businessKey: 'refund' }, { ticketId: 'refund-ticket', projectId: a + ':after-sales' }]) {
      expect(await bridge(a, 'getRefundApproval', input)).toMatchObject({ id: approvalId })
      for (const org of [b, null]) expect(await bridge(org, 'getRefundApproval', input)).toBeNull()
      for (const named of [input, { approvalId: 'unknown' }]) {
        await expect(bridge(b, 'submitRefundApprovalDecision', { ...named, action: 'approve', actorId: fx.users.bAdmin }))
          .rejects.toThrow('Refund approval not found')
      }
    }
    expect(await bridge(b, 'submitRefundApproval', command(b))).toMatchObject({ created: true })
    expect((await fx.db.query('SELECT status FROM approval_instances WHERE id = $1', [approvalId])).rows).toEqual([{ status: 'pending' }])
  })

  it('binds integration calls from another plugin to the host tenant', async () => {
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const { a, b, c } = fx.orgs
    const call = (method: string, input: object) => plugin.communication.call('integration-core', method, input)
    const refused = { code: 'CROSS_ORG_REFERENCE' }
    const free = ['getStatus', 'listAdapterKinds', 'listStagingDescriptors', 'ping']
    const named = { tenantId: a, projectId: a + ':integration-core', id: 'old', pipelineId: 'old' }
    for (const method of methods('integration-core')) {
      if (free.includes(method)) expect(await call(method, {}), method).toBeTruthy()
      else for (const org of [b, c]) await expect(tenantContext.runAsync(org, () => call(method, named)), method).rejects.toMatchObject(refused)
    }
    const list = (tenantId: string) => call('listPipelines', { tenantId })
    await expect(list(a)).rejects.toMatchObject(refused)
    await expect(tenantContext.runAsync(c, () => list(c))).rejects.toMatchObject(refused)
    expect(await tenantContext.runAsync(a, () => list(a))).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'old' })]))
    expect((await fx.db.query("SELECT 1 FROM plugin_multitable_object_registry WHERE project_id = $1 AND object_id = 'plm_raw_items'",
      [a + ':integration-core'])).rows).toEqual([])
  })

  it('asks for no organization in compatibility mode', async () => {
    const { a, b } = fx.orgs
    const status = async (actor: ActorKey, method: string, path: string, body?: object) => {
      const reply = await fx.call(actor, method, path, { body })
      return [reply.status, reply.code]
    }
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    try {
      const saved = await fx.call('aAdmin', 'POST', root + '/pipelines', { body: { ...pipeline, name: 'Across' } })
      expect.soft(saved.status, saved.text).toBe(201)
      expect.soft(await status('aAdmin', 'POST', root + '/external-systems', {
        id: 'other', name: `${marker} other`, kind: 'metasheet:multitable', role: 'target',
        config: (await fx.db.query("SELECT config FROM integration_external_systems WHERE id = 'other'")).rows[0].config,
      })).toEqual([201, undefined])
      expect.soft(await status('aAdmin', 'GET', root + '/external-systems/src/objects')).toEqual([200, undefined])
      expect.soft((await fx.call('aMember', 'GET', root + '/stock-preparation/project-targets')).text).toContain('WRONG')
      expect.soft(await status('aAdmin', 'GET', `/api/multitable/stock-prep-flow-context/${fx.objects.a.ids.approval}`)).toEqual([200, undefined])
      // Without a tenant of the host's context, and for the tenant that the call names.
      expect.soft(await plugin.communication.call('integration-core', 'listPipelines', { tenantId: a }))
        .toEqual(expect.arrayContaining([expect.objectContaining({ id: 'old' }), expect.objectContaining({ name: 'Across' })]))
      expect.soft(await plugin.communication.call('after-sales', 'getNotificationTopics', { tenantId: b })).not.toHaveLength(0)
      expect.soft(await plugin.communication.call('after-sales-approval-bridge', 'getRefundApproval', { businessKey: 'refund' }))
        .toMatchObject({ status: 'pending' })
      vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', undefined)
      expect.soft(await status('bMember', 'GET', `${root}/table-actions/${ACTION}/conflict-policies`)).toEqual([200, undefined])
    } finally {
      vi.stubEnv('MULTI_ORG_ENABLED', 'true')
      vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    }
  })

  it('answers B for a project number the same, byte for byte, whether or not A has a project under it', async () => {
    const { a, b } = fx.orgs
    const numbered = http('MX-40').filter(row => row.path!.includes(':projectNo'))
    expect(numbered.length).toBeGreaterThan(40)
    const create = numbered.find(row => row.method === 'POST' && row.path!.endsWith('/:projectNo/target'))!
    const others = numbered.filter(row => row !== create)
    const raw = async (actor: ActorKey, rows: EntryRow[]) => {
      const answers: Record<string, string> = {}
      for (const row of rows) {
        const reply = await ask(actor, row, concretePath(row.path!, name => name === 'projectNo' ? 'NUMBERED' : UNKNOWN), {})
        answers[row.key] = `${reply.status} ${reply.text}`
      }
      return answers
    }
    const reads = others.filter(row => row.method === 'GET')
    // Nobody has a project under the number yet.
    const nobody = { member: await raw('bMember', others), admin: await raw('bAdmin', others) }
    const ownerBefore = await raw('aAdmin', reads)
    const sheet = await ensure(a, 'numbered')
    await fx.db.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id)
      VALUES ('numbered', $1, 'NUMBERED', $2, 'numbered')`, [a, sheet.sheet.id])
    // Now A has one. B asks the very same requests again.
    const theirs = { member: await raw('bMember', others), admin: await raw('bAdmin', others) }
    const ownerAfter = await raw('aAdmin', reads)
    // Byte for byte: nothing is replaced, B asks the same requests of the same number both times.
    expect(theirs).toEqual(nobody)
    // And the answer is the one each route keeps: 409 where it asks for a project that is there, its own 200 where "none" is a state.
    const said = (answer: string) => answer.startsWith('200 ') ? answer : `${answer.split(' ')[0]} ${JSON.parse(answer.slice(answer.indexOf(' ') + 1)).error.code}`
    expect(Object.fromEntries(others.map(row => [row.key, [said(nobody.admin[row.key]!), said(nobody.member[row.key]!)]]))).toEqual(PROJECT_NO_ANSWERS)
    // The route that creates a project: B gets one of its own under the number, and A's stays as it was.
    const projectsOfA = async () => (await fx.db.query(`SELECT to_jsonb(t) AS row FROM integration_stock_prep_project_target t
      WHERE tenant_id = $1 ORDER BY t.id`, [a])).rows
    const recordsOfA = async () => (await fx.db.query(`SELECT r.id, r.version, r.data FROM meta_records r JOIN meta_sheets s ON s.id = r.sheet_id
      JOIN meta_bases base ON base.id = s.base_id WHERE base.org_id = $1 ORDER BY r.id`, [a])).rows
    const before = [await projectsOfA(), await recordsOfA()]
    const made: string[] = []
    for (const [actor, status, created] of [['bMember', 201, true], ['bAdmin', 200, false]] as const) {
      const reply = await ask(actor, create, concretePath(create.path!, () => 'NUMBERED'), {})
      expect([reply.status, reply.data.data.projectNo, reply.data.data.created], reply.text).toEqual([status, 'NUMBERED', created])
      made.push(reply.data.data.sheetId)
    }
    expect(made[0]).toBe(made[1])
    expect(made[0]).not.toBe(sheet.sheet.id)
    expect((await fx.db.query('SELECT base.org_id FROM meta_sheets s JOIN meta_bases base ON base.id = s.base_id WHERE s.id = $1', [made[0]])).rows)
      .toEqual([{ org_id: b }])
    expect([await projectsOfA(), await recordsOfA()]).toEqual(before)
    // A row is claimed when its owner is answered otherwise once the project is there, and it names nothing below the project:
    // the routes of a continuation, an execution and a hold have no real one of A here (their cases are in
    // org-object-cases-h10p-projects*.db.test.ts). An owner who is refused or failed has not reached the project, and an
    // administrator of B who is refused up front is answered the same whatever A has: neither claims the row.
    const status = (answer: string) => Number(answer.split(' ')[0])
    const reached = (key: string) => status(ownerAfter[key]!) < 500 && ![401, 403].includes(status(ownerAfter[key]!))
      && ![401, 403].includes(status(nobody.admin[key]!))
    const found = reads.filter(row => ownerBefore[row.key] !== ownerAfter[row.key] && reached(row.key)
      && !/:(?!projectNo\b)\w+/.test(row.path!))
    expect([...found.map(row => row.key), create.key].sort()).toEqual([...BY_PROJECT_NO].sort())
  }, 1_200_000)

  /*
   * What is proven against real objects of A, by kind of assertion. The same lists are what matrix-expectations claims
   * (org-isolation/manifests/integration-object-cases.ts), so a row counts as proven only while its assertion holds; the
   * other rows of these families stay in pending-object-cases.ts.
   */
  let measured: Promise<Record<'byId' | 'lists' | 'references' | 'unwritten', string[]>> | undefined
  const measure = () => measured ??= measureRows()

  async function measureRows() {
    const { a, b } = fx.orgs
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    await fx.db.query(`INSERT INTO integration_pipelines
      (id, tenant_id, name, source_system_id, source_object, target_system_id, target_object, status, created_by)
      VALUES ('mine', $1, $3, 'local', 'items', 'dst', 'items', 'active', $2)`, [a, fx.users.aAdmin, marker + ' mine'])
    await fx.db.query(`INSERT INTO integration_field_mappings (id, pipeline_id, source_field, target_field)
      VALUES ('mine-mapping', 'mine', 'code', 'code')`)
    await fx.db.query(`INSERT INTO integration_runs (id, tenant_id, pipeline_id, mode, triggered_by, status, error_summary)
      VALUES ('a-run', $1, 'mine', 'manual', 'api', 'failed', $2)`, [a, marker])
    await fx.db.query(`INSERT INTO integration_dead_letters (id, tenant_id, run_id, pipeline_id, source_payload, error_code, error_message)
      VALUES ('a-letter', $1, 'a-run', 'mine', '{}', 'FAILED', $2)`, [a, marker])
    await fx.db.query(`INSERT INTO integration_templates (id, tenant_id, name, source_kind, source_object, target_kind, target_object)
      VALUES ('a-template', $1, $2, 'metasheet:staging', 'items', 'metasheet:multitable', 'items'),
        ('a-template-again', $1, $2 || ' again', 'metasheet:staging', 'items', 'metasheet:multitable', 'items')`, [a, marker])
    await fx.db.query(`INSERT INTO integration_read_source_configs (id, tenant_id, system_id, object, mode, config, content_key, version)
      VALUES ('a-config', $1, 'local', $2, 'single_record', '{}', 'key', 1)`, [a, marker])
    await fx.db.query(`INSERT INTO integration_read_source_composition_configs (id, tenant_id, name, config, content_key, version)
      VALUES ('a-composition', $1, $2, '{}', 'key', 1)`, [a, marker])
    await fx.db.query(`INSERT INTO integration_bridge_agent_checklists (id, tenant_id, checklist, content_key, version, status)
      VALUES ('a-checklist', $1, $2, 'key', 1, 'approved')`, [a, JSON.stringify({ name: marker })])

    const own: Record<string, string> = {
      'bridge-agent-checklists': 'a-checklist', 'dead-letters': 'a-letter', 'external-systems': 'local', pipelines: 'mine',
      'read-source-compositions': 'a-composition', 'read-source-configs': 'a-config', runs: 'a-run', templates: 'a-template',
      projectNo: 'RIGHT', ...afterSales,
      sheetId: fx.objects.a.ids.sheet!, recordId: fx.objects.a.ids.record!, instanceId: fx.objects.a.ids.approval!,
    }
    const unknown = Object.fromEntries(Object.keys(own).map(kind => [kind, 'unknown-' + kind]))
    const again: Record<string, string> = { ...own, templates: 'a-template-again', ...afterSalesAgain }
    const setOf = (row: EntryRow) => row.kind === 'override' ? again : own
    // The approval of a hand-over, so that its owner's side of the context route has something to find.
    await fx.db.query(`UPDATE approval_instances SET metadata = metadata || '{"stockPreparationFlowId": "flow"}' WHERE id = $1`, [own.instanceId])
    const stored = async () => {
      const { rows } = await fx.db.query(`SELECT table_name AS name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'tenant_id' AND table_name LIKE 'integration\\_%' ORDER BY 1`)
      const state: Record<string, unknown> = {}
      for (const { name } of rows) {
        state[name] = (await fx.db.query(`SELECT to_jsonb(t) AS row FROM ${name} t WHERE tenant_id = $1 ORDER BY to_jsonb(t)::text`, [a])).rows
      }
      state.records = (await fx.db.query(`SELECT r.id, r.version, r.data FROM meta_records r JOIN meta_sheets s ON s.id = r.sheet_id
        JOIN meta_bases base ON base.id = s.base_id WHERE base.org_id = $1 ORDER BY r.id`, [a])).rows
      return state
    }
    const ids = new RegExp([...Object.values(own), ...Object.values(again), ...Object.values(unknown), 'UNKNOWN', '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
      '\\d{4}-\\d\\d-\\d\\dT[0-9:.]+Z'].sort((x, y) => y.length - x.length).join('|'), 'g')
    const outcome = (reply: Reply) => JSON.stringify([reply.status, reply.code, reply.text.replace(ids, '*')])

    const kindOf = (row: EntryRow, name: string): string =>
      row.family === 'MX-40' && (name === 'id' || name === 'runId') ? row.path!.split('/')[3]! : name
    const objects = (row: EntryRow) => [...row.path!.matchAll(/:(\w+)/g)].map(([, name]) => kindOf(row, name!)).filter(kind => kind in own)
    const queryOf = (row: EntryRow) => row.path!.endsWith('/schema') ? '?object=items' : ''
    const pathOf = (row: EntryRow, set: Record<string, string>) =>
      concretePath(row.path!, name => name === 'actionId' ? ACTION : set[kindOf(row, name)] ?? UNKNOWN)

    const named = (set: Record<string, string>) => ({
      pipelineId: set.pipelines!, runId: set.runs!, systemId: set['external-systems']!, projectNo: set.projectNo!,
    })
    const fields = {
      templateId: 'after-sales-default', ticketNo: 'of B', title: 'of B', name: 'of B', customerCode: 'of B', customerName: 'of B',
      partNo: 'of B', assetCode: 'of B', dueAt: '2026-01-01', scheduledAt: '2026-01-01', refundAmount: 1, followUpOwner: fx.users.bMember,
    }
    const body = (row: EntryRow, set: Record<string, string>): object =>
      row.family === 'MX-42' ? fields : row.path!.endsWith('/instantiate')
        ? { sourceSystemId: set['external-systems'], targetSystemId: 'dst' }
        : /\/(read|run)$/.test(row.path!) && row.path!.includes('/read-source') ? { inputs: { key: 'one' } } : {}
    const send = (actor: ActorKey, row: EntryRow, set: Record<string, string>, payload = body(row, set), query = queryOf(row)) =>
      ask(actor, row, pathOf(row, set) + query, payload)
    const others = ['bMember', 'bAdmin'] as const

    const rows = [...http('MX-40'), ...http('MX-42'), ...http('MX-21').filter(row => row.path!.includes('/stock-prep-') && !row.path!.includes(':batchId'))]
    const reads = (row: EntryRow) => row.method === 'GET' && !row.path!.includes(':')
    // Rows that take a project number are compared apart: a number is not an object that only one organization can have.
    const byIdRows = rows.filter(row => objects(row).length > 0 && !row.path!.includes(':projectNo'))
    // What removes an object goes last, so that the owner's own requests still find theirs.
    const removes = (row: EntryRow) => row.method === 'DELETE' || row.kind === 'override' || /\/(retire|delete\/confirm)$/.test(row.path!)
    const before = await stored()
    const byId: string[] = []
    const lists: string[] = []
    const refs: string[] = []
    const unwritten: string[] = []

    // Asked by B: the same answer for A's objects as for objects nobody has.
    const same = new Set<string>()
    for (const row of byIdRows) {
      let alike = true
      for (const actor of others) {
        const foreign = await send(actor, row, setOf(row))
        const missing = await send(actor, row, unknown)
        if (outcome(foreign) !== outcome(missing) || foreign.text.includes(marker)) alike = false
        // Access by id answers as not found, to a member too; 422 is how a write that names another object is refused.
        if (foreign.status !== 404) alike = false
      }
      if (alike) same.add(row.key)
    }
    const unlisted = new Set<string>()
    for (const row of rows.filter(reads)) {
      const query = '?' + new URLSearchParams(named(own))
      let closed = true
      for (const actor of others) {
        const plain = await send(actor, row, own)
        const asked = await send(actor, row, own, {}, query)
        const missing = await send(actor, row, unknown, {}, '?' + new URLSearchParams(named(unknown)))
        if (plain.text.includes(marker) || asked.text.includes(marker) || outcome(asked) !== outcome(missing)) closed = false
        if (actor === 'bAdmin' && plain.status !== 200) closed = false
      }
      if (closed) unlisted.add(row.key)
    }
    // A request of B that names A, for a route whose path names nothing: it succeeds in B and leaves A as it was.
    for (const row of rows.filter(candidate => candidate.family === 'MX-42' && candidate.method !== 'GET' && !candidate.path!.includes(':'))) {
      const at = await stored()
      const naming = injectOrg({ url: pathOf(row, own), byId: false, closedQuery: false }, a)
      const reply = await ask('bAdmin', row, naming.url, { ...fields, tenantId: a, orgId: a, projectId: a + ':after-sales' }, naming.headers)
      if (reply.status < 300 && !reply.text.includes(marker) && JSON.stringify(await stored()) === JSON.stringify(at)) unwritten.push(row.key)
    }
    expect(await stored()).toEqual(before)

    // Calls of another plugin have no HTTP route: the same from the host's tenant B.
    const call = async (org: string, method: string, input: object) => {
      try {
        return JSON.stringify(['ok', await tenantContext.runAsync(org, () => plugin.communication.call('integration-core', method, input))]).replace(ids, '*')
      } catch (error: any) {
        return JSON.stringify(['refused', error?.name, error?.code, String(error?.message).replace(ids, '*')])
      }
    }
    const inputs: Record<string, (set: Record<string, string>) => object> = {
      getPipeline: set => ({ id: set.pipelines }), getExternalSystem: set => ({ id: set['external-systems'] }),
      getDeadLetter: set => ({ id: set['dead-letters'] }), listPipelineRuns: set => ({ pipelineId: set.pipelines }),
      replayDeadLetter: set => ({ id: set['dead-letters'] }), runPipeline: set => ({ pipelineId: set.pipelines }),
    }
    for (const [method, input] of Object.entries(inputs)) {
      const key = `plugin-api integration-core.${method}`
      const foreign = await call(b, method, { tenantId: b, ...input(own) })
      const missing = await call(b, method, { tenantId: b, ...input(unknown) })
      const unwrittenByB = JSON.stringify(await stored()) === JSON.stringify(before)
      const mineUnknown = await call(a, method, { tenantId: a, ...input(unknown) })
      const mine = await call(a, method, { tenantId: a, ...input(own) })
      if (foreign !== missing || foreign.includes(marker) || !unwrittenByB || mine === mineUnknown) continue
      // Either the object is refused as not found, or a listing of it is empty while the owner's has it.
      if (/^\["refused","[A-Za-z]*NotFound/.test(foreign)) byId.push(key)
      else if (foreign === '["ok",[]]' && mine.includes(marker)) lists.push(key)
    }

    // The owner's side of a list: it shows the objects that the other organization's list did not.
    for (const row of rows.filter(reads)) {
      if (!unlisted.has(row.key)) continue
      const mine = await send('aAdmin', row, own)
      if (mine.status === 200 && mine.text.includes(marker)) lists.push(row.key)
    }
    // The owner's side of each: the object changes the answer, so the request does reach it.
    for (const row of [...byIdRows.filter(row => !removes(row)), ...byIdRows.filter(removes)]) {
      if (!same.has(row.key)) continue
      const missing = await send('aAdmin', row, unknown)
      const mine = await send('aAdmin', row, setOf(row))
      if (outcome(mine) !== outcome(missing) && mine.status < 500 && ![403, 404].includes(mine.status)) byId.push(row.key)
    }
    // Writes that refer to another object: the other organization's is refused as one that nobody has, nothing is stored in
    // either organization, and the same write of the object's own organization is taken.
    const written = async () => {
      const contents: Record<string, unknown> = {}
      for (const table of ['integration_external_systems', 'integration_pipelines', 'integration_read_source_configs',
        'integration_read_source_composition_configs']) {
        contents[table] = (await fx.db.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows
      }
      return contents
    }
    const rowOf = (key: string) => entryRows().find(row => row.key === key)!
    const reference = async (key: string, actor: ActorKey, theirs: object, nobodys: object, ownerActor: ActorKey, ours: object) => {
      const at = await written()
      const foreign = await ask(actor, rowOf(key), rowOf(key).path!, theirs)
      const missing = await ask(actor, rowOf(key), rowOf(key).path!, nobodys)
      const untouched = JSON.stringify(await written()) === JSON.stringify(at)
      const mine = await ask(ownerActor, rowOf(key), rowOf(key).path!, ours)
      if (foreign.status === 422 && foreign.code === 'CROSS_ORG_REFERENCE' && outcome(foreign) === outcome(missing) && untouched && mine.status < 300) {
        refs.push(key)
      }
    }
    const referring = (sourceSystemId: string, targetSystemId: string) => ({ ...pipeline, name: 'Referring', sourceSystemId, targetSystemId })
    await reference('POST /api/integration/pipelines', 'bAdmin', referring('local', 'dst'), referring('nobody-source', 'nobody-target'),
      'aAdmin', referring('local', 'dst'))
    const lookup = {
      version: 1, systemId: 'local', requiredKind: 'erp:k3-wise-webapi', object: 'material', mode: 'resolver_lookup',
      readPath: '/K3API/Material/GetList', readMethod: 'POST', operations: ['read'], keyField: 'FNumber',
      containerPaths: ['Data.Rows'], resolverRule: 'exactly_one', fieldMap: [{ source: 'FItemID', target: 'internal_id' }],
    }
    await reference('POST /api/integration/read-source-configs', 'bAdmin', { config: lookup }, { config: { ...lookup, systemId: 'nobody' } },
      'aAdmin', { config: lookup })
    const approved: string[] = []
    for (const object of ['unit', 'group']) {
      const made = await ask('aAdmin', rowOf('POST /api/integration/read-source-configs'), root + '/read-source-configs', { config: { ...lookup, object } })
      expect(made.status, made.text).toBeLessThan(300)
      const id = made.data.data.id
      await fx.call('aAdmin', 'POST', `${root}/read-source-configs/${id}/approve`, { body: {} })
      approved.push(id)
    }
    const composed = (first: string, second: string) => ({ config: {
      version: 1, name: 'Referring', operations: ['read'],
      steps: [{ id: 'a', readSourceConfigId: first }, { id: 'b', readSourceConfigId: second, input: { fromStep: 'a', sourceTarget: 'internal_id', toInput: 'key' } }],
    } })
    await reference('POST /api/integration/read-source-compositions', 'bAdmin', composed(approved[0]!, approved[1]!),
      composed('nobody-first', 'nobody-second'), 'aAdmin', composed(approved[0]!, approved[1]!))
    // A sheet of another organization in a setting: the same, asked by the organization that writes it.
    const foreignSheet = (await fx.db.query("SELECT config->'objects'->'items'->>'sheetId' AS id FROM integration_external_systems WHERE id = 'src'")).rows[0].id
    const ownSheet = (await fx.db.query("SELECT config->'objects'->'items'->>'sheetId' AS id FROM integration_external_systems WHERE id = 'local'")).rows[0].id
    const setting = (sheetId: string) => ({ name: 'Referring', kind: 'metasheet:staging', role: 'source', config: { objects: { items: { sheetId, fields: ['code'] } } } })
    await reference('POST /api/integration/external-systems', 'aAdmin', setting(foreignSheet), setting('sheet_nobody'), 'aAdmin', setting(ownSheet))
    return {
      byId: byId.sort(), lists: lists.sort(), references: refs.sort(), unwritten: unwritten.sort(),
    }
  }

  it('answers for a real object of another organization as for an unknown one, while its owner finds it', async () => {
    expect((await measure()).byId).toEqual([...BY_ID].sort())
  }, 1_200_000)

  it('lists an organization’s objects to that organization and to no other', async () => {
    expect((await measure()).lists).toEqual([...LISTS].sort())
  }, 1_200_000)

  it('refuses a write that refers to another organization’s object as one that refers to nothing, and stores nothing', async () => {
    expect((await measure()).references).toEqual([...REFERENCE_WRITES].sort())
  }, 1_200_000)

  it('writes nothing of the organization that a request names when its path names no object', async () => {
    expect((await measure()).unwritten).toEqual([...UNWRITTEN].sort())
  }, 1_200_000)

  it('refuses to instantiate a template of the own organization over a system of another one or of nobody', async () => {
    const { b } = fx.orgs
    const sheet = await ensure(b, 'instantiated')
    for (const [id, kind, role] of [['b-source', 'metasheet:staging', 'source'], ['b-target', 'metasheet:multitable', 'target']] as const) {
      await fx.db.query(`INSERT INTO integration_external_systems (id, tenant_id, name, kind, role, config, status)
        VALUES ($1, $2, $3, $4, $5, $6, 'active')`, [id, b, 'B ' + role, kind, role, { objects: { items: { sheetId: sheet.sheet.id, fields: ['code'] } } }])
    }
    await fx.db.query(`INSERT INTO integration_templates (id, tenant_id, name, source_kind, source_object, target_kind, target_object)
      VALUES ('b-template', $1, 'B template', 'metasheet:staging', 'items', 'metasheet:multitable', 'items')`, [b])
    const instantiate = (sourceSystemId: string, targetSystemId: string) =>
      fx.call('bAdmin', 'POST', root + '/templates/b-template/instantiate', { body: { sourceSystemId, targetSystemId } })
    const pipelines = async () => (await fx.db.query('SELECT id FROM integration_pipelines WHERE tenant_id = $1 ORDER BY id', [b])).rows
    const before = await pipelines()
    // 'local' and 'dst' are the systems of A.
    for (const [source, target] of [['local', 'b-target'], ['b-source', 'dst'], ['nobody', 'b-target'], ['b-source', 'nobody']] as const) {
      const reply = await instantiate(source, target)
      expect.soft([reply.status, reply.code], `${source} ${target} ${reply.text}`).toEqual([422, 'CROSS_ORG_REFERENCE'])
    }
    expect(await pipelines()).toEqual(before)
    const own = await instantiate('b-source', 'b-target')
    expect(own.status, own.text).toBe(201)
  })

  it('reads nothing below a project number from a registration that does not count', async () => {
    const { a } = fx.orgs
    // The registration of beforeAll: project WRONG of A, on a sheet of B. It gets project columns and a pilot mark to tell.
    const { rows: [wrong] } = await fx.db.query(`UPDATE integration_stock_prep_project_target
      SET responsible_label = 'Of the wrong row', note = 'Of the wrong row', pilot_enabled_at = now(), pilot_enabled_by = $1, pilot_readiness_version = 1
      WHERE id = 'wrong' RETURNING to_jsonb(integration_stock_prep_project_target) AS row`, [fx.users.aAdmin])
    const paths = ['material-change-rules', 'project-fields', 'pilot']
    const answers = async () => {
      const said: Record<string, [number, string]> = {}
      for (const path of paths) {
        const reply = await fx.call('aAdmin', 'GET', `${root}/stock-preparation/projects/WRONG/target/${path}`)
        said[path] = [reply.status, reply.text]
      }
      return said
    }
    const registered = await answers()
    await fx.db.query("DELETE FROM integration_stock_prep_project_target WHERE id = 'wrong'")
    let unregistered: Awaited<ReturnType<typeof answers>>
    try {
      unregistered = await answers()
    } finally {
      await fx.db.query(`INSERT INTO integration_stock_prep_project_target
        SELECT * FROM jsonb_populate_record(NULL::integration_stock_prep_project_target, $1)`, [wrong.row])
    }
    expect(paths.map(path => unregistered[path]![0])).toEqual([409, 200, 200])
    for (const path of paths) expect.soft(registered[path], path).toEqual(unregistered[path])

    // The route of the rules asks `get` first, which hides the row already. The read of the rules hides it by itself too.
    const require = createRequire(import.meta.url)
    const lib = '../../../../plugins/plugin-integration-core/lib/'
    const { createStockPreparationProjectTargetStore } = require(lib + 'stock-preparation-project-target-store.cjs')
    const store = createStockPreparationProjectTargetStore({
      db: require(lib + 'db.cjs').createDb({ database: plugin.api.database }), sheetAuthority: plugin.services.multitableSheetOrgAuthority,
    })
    const rules = (projectNo: string, sheetId: string) => store.getMaterialChangeRules({ tenantId: a, projectNo, sheetId })
    const { rows: [right] } = await fx.db.query("SELECT sheet_id FROM integration_stock_prep_project_target WHERE id = 'right'")
    expect(await rules('RIGHT', right.sheet_id)).toBeTruthy()
    await expect(rules('WRONG', wrong.row.sheet_id)).rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_ABSENT' })
  })

  // The routes of these ask for the project first, which hides such a row already. Each read under a lock hides it by
  // itself too: the store is called as a route calls it.
  it('neither hands out nor writes a registration that does not count', async () => {
    const { a } = fx.orgs
    const require = createRequire(import.meta.url)
    const lib = '../../../../plugins/plugin-integration-core/lib/'
    const { createStockPreparationProjectTargetStore } = require(lib + 'stock-preparation-project-target-store.cjs')
    const store = createStockPreparationProjectTargetStore({
      db: require(lib + 'db.cjs').createDb({ database: plugin.api.database }), sheetAuthority: plugin.services.multitableSheetOrgAuthority,
    })
    const stored = async (id: string) => (await fx.db.query(
      'SELECT to_jsonb(t) AS row FROM integration_stock_prep_project_target t WHERE id = $1', [id])).rows[0].row
    const registered = async (id: string) => {
      const row = await stored(id)
      return { tenantId: a, projectNo: row.project_no as string, sheetId: row.sheet_id as string }
    }
    const absent = { code: 'STOCK_PREPARATION_PROJECT_ABSENT' }
    const access = async () => true
    const audited = async () => undefined

    /** Every call on one registration, in an order that leaves it active. */
    const calls = async (id: 'right' | 'wrong') => {
      const key = await registered(id)
      const who = { tenantId: a, projectNo: key.projectNo, actorId: fx.users.aAdmin, expectedTargetId: id }
      const rules = async () => {
        const own = await store.getMaterialChangeRules({ tenantId: a, projectNo: 'RIGHT', sheetId: (await registered('right')).sheetId })
        return store.updateMaterialChangeRules({
          ...who, expectedVersion: own.version, rules: own.rules, editorVersion: 2, recheckAccess: access, onUpdated: audited,
        })
      }
      const fields = async () => {
        const row = await stored(id)
        return store.updateProjectFields({
          ...who, fields: { note: 'written' }, expected: { note: row.note },
          expectedRegistrationVersion: createHash('sha256').update('project-fields:').update(id).digest('hex'),
        })
      }
      return {
        'the registration row': () => store.getActiveRegistrationId(key),
        'the rules binding': () => store.getMaterialRulesBinding(key),
        'the material rules': rules,
        'the project fields': fields,
        'the pilot mark': () => store.markPilotEnabled({ ...who, readinessVersion: 1 }),
        'the archive': () => store.archive(who),
        'the restore': () => store.restore(who),
      }
    }

    /** What each call answers, the refusal by its code: all of them are made, so that each shows on its own. */
    const outcomes = async (made: Awaited<ReturnType<typeof calls>>): Promise<Record<string, unknown>> => {
      const said: Record<string, unknown> = {}
      for (const [name, call] of Object.entries(made)) {
        said[name] = await call().then(value => value === null ? 'none' : 'answered', (error: { code?: string }) => error.code)
      }
      return said
    }
    const writes = ['the material rules', 'the project fields', 'the pilot mark', 'the archive', 'the restore'] as const

    const before = await stored('wrong')
    expect(await outcomes(await calls('wrong'))).toEqual({
      'the registration row': 'none', 'the rules binding': 'none',
      ...Object.fromEntries(writes.map(name => [name, absent.code])),
    })
    expect(await stored('wrong')).toEqual(before)

    const own = await calls('right')
    expect(await own['the registration row']()).toBe('right')
    expect(await own['the rules binding']()).toMatchObject({ targetId: 'right' })
    for (const name of writes) await expect(own[name](), name).resolves.toBeTruthy()
    expect((await stored('right')).note).toBe('written')
  })
})
