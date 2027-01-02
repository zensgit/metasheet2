import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as migration from '../../src/db/migrations/zzzz20261229232000_org_root_tables'
import type { Database } from '../../src/db/types'
import { DataSourceManager, withDataSourceRequestOrg } from '../../src/data-adapters/DataSourceManager'
import { createDataSourcePluginFacade } from '../../src/data-adapters/data-source-plugin-facade'
import { EventBus } from '../../src/integration/events/event-bus'
import { AutomationExecutor } from '../../src/multitable/automation-executor'
import { createCustomTemplate, getCustomTemplate, listCustomTemplates, softDeleteCustomTemplate } from '../../src/multitable/custom-template-store'
import { listAutomationDingTalkGroupDeliveries } from '../../src/multitable/dingtalk-group-delivery-service'
import { DingTalkGroupDestinationService } from '../../src/multitable/dingtalk-group-destination-service'
import { sendStockPreparationHandoffNotificationToDestinations, type StockPreparationHandoffNotification } from '../../src/multitable/stock-preparation-handoff-notifier'
import { createBatch, deliverHandoffNotices, loadBatch, operation, recoverHandoffNotices } from '../../src/multitable/stock-preparation-row-handoff'
import { reconcileHandoffFlows } from '../../src/multitable/stock-preparation-handoff-flow'
import { buildTemplateInstallScopeDigest, runDeduplicatedTemplateInstall } from '../../src/multitable/template-install-dedupe'
import { createMigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { expectDownRefused, expectMigrationGivesUp, orgMigrationAlone } from '../helpers/org-migrations-after'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))
vi.mock('../../src/integrations/dingtalk/client', async (original) => {
  const actual = await original<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('test', null)) }
})
vi.mock('../../src/integrations/dingtalk/robot', async (original) => ({
  ...await original<typeof import('../../src/integrations/dingtalk/robot')>(),
  normalizeDingTalkRobotWebhookUrl: (value: string) => value,
}))

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('org-root-tables.db.test.ts needs DATABASE_URL')

describe.skipIf(!url)('organization ownership of sources, destinations, templates and record tasks', () => {
  let fx: MultiOrgFixture
  let db: Kysely<unknown>
  let groups: DingTalkGroupDestinationService
  const sent = vi.fn(async () => new Response(JSON.stringify({ errcode: 0 })))
  const query = (statement: string, params?: unknown[]) => fx.db.query(statement, params)
  const blockers = async (table: string) => (await query(
    'SELECT * FROM mo.mo_scoped_table_blockers() WHERE table_name = $1', [table],
  )).rows[0]

  async function destinationRights() {
    const { aMember, aAdmin } = fx.users
    const sheet = fx.objects.a.ids.sheet!
    const org = fx.orgs.a
    const list = async (user: string, sheetId?: string) =>
      (await groups.listDestinations(user, sheetId, undefined, org)).map(row => row.id).sort()
    const manual = (id: string, user: string, sheetId?: string, orgId?: string) =>
      groups.testSend(id, user, {}, sheetId, orgId, org).then(() => 'sent', (err: Error) => err.message)
    const server = (id: string) => groups.sendToDestination(id, { tenantId: org }).then(() => true, () => false)
    sent.mockClear()
    return {
      mine: await list(aMember), onSheet: await list(aMember, sheet), peer: await list(aAdmin, sheet),
      manual: [
        await manual('private', aMember), await manual('private', aAdmin),
        await manual('sheet', aAdmin, sheet), await manual('sheet', aAdmin),
        await manual('org', aAdmin, undefined, org), await manual('org', aAdmin),
      ],
      server: [await server('private'), await server('sheet'), await server('org')],
      calls: sent.mock.calls.length,
    }
  }
  const SEEDED = ['home', 'bound', 'legacy', 'conflict', 'created', 'no-evidence', 'unregistered']
  let before: Awaited<ReturnType<typeof destinationRights>>
  let takeBack: () => Promise<void>
  let apply: () => Promise<void>

  beforeAll(async () => {
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    vi.stubEnv('ENCRYPTION_KEY', randomUUID())
    vi.stubEnv('ENCRYPTION_SALT', randomUUID())
    fx = await createMultiOrgFixture(url!)
    db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: fx.db }) })
    groups = new DingTalkGroupDestinationService(db as Kysely<Database>, sent)
    const { a, b } = fx.orgs
    const { aMember, bMember, aAdmin } = fx.users
    mode.strict = false
    ;({ takeBack, apply } = orgMigrationAlone(db, migration))
    await takeBack()
    await query(`INSERT INTO data_sources (id, name, type, config, owner_id, tenant_id) VALUES
      ('home', 'home', 'postgres', '{}', $1, null), ('bound', 'bound', 'postgres', '{}', 'unknown', ''),
      ('legacy', 'legacy', 'postgres', '{}', 'unknown', null), ('conflict', 'conflict', 'postgres', '{}', $1, $2),
      ('created', 'created', 'postgres', '{}', 'unknown', null), ('unregistered', 'unregistered', 'postgres', '{}', $1, 'no-such-org'),
      ('no-evidence', 'no-evidence', 'postgres', '{}', 'unknown', null)`, [aMember, a])
    await query("INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ('12345678', $1, 'test')", [a])
    await query(`INSERT INTO audit_logs (event_type, event_category, action, resource_type, resource_id, user_id)
      VALUES ('CREATE', 'SYSTEM', 'create', 'data_source', 'created', 12345678)`)
    await query("UPDATE data_sources SET scope_kind = 'legacy_private' WHERE id = 'home'")
    await query(`INSERT INTO integration_external_systems (id, name, tenant_id, connection_id, config, role, kind) VALUES
      ('one', 'one', $1, 'bound', '{}', 'source', 'data-source:sql-readonly'),
      ('two', 'two', $1, 'conflict', '{}', 'source', 'data-source:sql-readonly'),
      ('three', 'three', $1, null, '{"dataSourceId":"legacy","dataSourceOwnerId":"unknown"}', 'source', 'data-source:sql-readonly'),
      ('four', 'four', $1, null, '{"dataSourceId":"no-evidence"}', 'source', 'data-source:sql-readonly')`, [b])
    await query(`INSERT INTO meta_multitable_custom_templates (id, name, definition, created_by)
      VALUES ('unscoped', 'unscoped', '{}', $1)`, [aAdmin])
    await query(`INSERT INTO meta_multitable_template_installs (scope_digest, tenant_id, actor_id, template_id, base_id, response)
      VALUES ('installed', $1, $2, 'template', $3, '{}')`, [a, aMember, fx.objects.b.ids.base])
    await query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, sheet_id, org_id)
      VALUES ('private', 'private', 'fake', $1, null, null), ('sheet', 'sheet', 'fake', $2, $3, null),
             ('org', 'org', 'fake', $2, null, $4)`, [aMember, bMember, fx.objects.a.ids.sheet, a])
    before = await destinationRights()
    await apply()
    mode.strict = true
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
  }, 120_000)

  it('applies only settled home and binding evidence, and attributes installs by base', async () => {
    const rows = await query(`SELECT d.id, d.tenant_id, v.verdict FROM data_sources d
      LEFT JOIN org_backfill_verdict v ON v.table_name = 'data_sources' AND v.row_id = d.id
      WHERE d.id IN ('home','bound','legacy','conflict','created','no-evidence','unregistered') ORDER BY d.id`)
    expect(rows.rows).toEqual([
      { id: 'bound', tenant_id: fx.orgs.b, verdict: 'assigned' },
      { id: 'conflict', tenant_id: fx.orgs.a, verdict: 'conflict' },
      { id: 'created', tenant_id: fx.orgs.a, verdict: 'assigned' },
      { id: 'home', tenant_id: fx.orgs.a, verdict: 'assigned' },
      { id: 'legacy', tenant_id: fx.orgs.b, verdict: 'assigned' },
      { id: 'no-evidence', tenant_id: null, verdict: null },
      { id: 'unregistered', tenant_id: fx.orgs.a, verdict: 'assigned' },
    ])
    expect(await blockers('data_sources')).toMatchObject({ checked: true, unresolved: '1', unattributed: '1' })
    // The tenant is a part of the key the install is found by. Whose it is follows from the base.
    expect((await query("SELECT tenant_id, owner_org_id FROM meta_multitable_template_installs WHERE scope_digest = 'installed'")).rows)
      .toEqual([{ tenant_id: fx.orgs.a, owner_org_id: fx.orgs.b }])
  })

  it('notes the tenant a source had by itself as evidence, and none that the backfill gave it', async () => {
    const { rows } = await query(`SELECT row_id, org_id FROM org_backfill_evidence
      WHERE table_name = 'data_sources' AND source = 'tenant' AND row_id = ANY($1::text[])`, [SEEDED])
    expect(rows).toEqual([{ row_id: 'conflict', org_id: fx.orgs.a }])
  })

  it('does not go back once a switch was moved or somebody decided an ownership', () => expectDownRefused(db, migration, 'root tables', {
    table: 'meta_multitable_custom_templates', migration: 'root-tables',
  }), 60_000)

  it('runs beside a system that is being saved with its connection', async () => {
    await takeBack()
    const saving = await fx.db.connect()
    try {
      await saving.query('BEGIN')
      await saving.query("UPDATE integration_external_systems SET name = name WHERE id = 'one'")
      const migrated = apply().then(() => 'migrated', (error: { code?: string }) => error.code)
      await vi.waitFor(async () => expect((await query(`SELECT 1 FROM pg_locks WHERE NOT granted
        AND relation = 'integration_external_systems'::regclass AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).rowCount).toBe(1), 20_000)
      // The foreign key reads the source, so the migration must not hold that table while it waits for this one.
      await saving.query(`INSERT INTO integration_external_systems (id, name, tenant_id, connection_id, config, role, kind)
        VALUES ('saved', 'saved', $1, 'bound', '{}', 'source', 'data-source:sql-readonly')`, [fx.orgs.b])
      await saving.query("DELETE FROM integration_external_systems WHERE id = 'saved'")
      await saving.query('COMMIT')
      expect(await migrated).toBe('migrated')
    } finally {
      await saving.query('ROLLBACK')
      saving.release()
    }
  }, 60_000)

  it('gives up when another transaction keeps a table', () => expectMigrationGivesUp(db, migration, 'data_sources'), 60_000)

  it('goes back only while the organization it gave a source can be derived again', async () => {
    const owners = async (trx: Kysely<unknown>) => (await sql`SELECT id, tenant_id, tenant_backfilled, tenant_before FROM data_sources
      WHERE id = ANY(${SEEDED}::text[]) ORDER BY id`.execute(trx)).rows
    await db.transaction().execute(async trx => {
      await sql`SAVEPOINT applied`.execute(trx)
      const settled = await owners(trx)
      await migration.down(trx)
      expect((await sql`SELECT id, tenant_id FROM data_sources WHERE id = ANY(${SEEDED}::text[]) ORDER BY id`.execute(trx)).rows).toEqual([
        { id: 'bound', tenant_id: '' }, { id: 'conflict', tenant_id: fx.orgs.a }, { id: 'created', tenant_id: null },
        { id: 'home', tenant_id: null }, { id: 'legacy', tenant_id: null }, { id: 'no-evidence', tenant_id: null },
        { id: 'unregistered', tenant_id: 'no-such-org' },
      ])
      expect((await sql`SELECT tenant_id FROM meta_multitable_template_installs WHERE scope_digest = 'installed'`.execute(trx)).rows)
        .toEqual([{ tenant_id: fx.orgs.a }])
      await migration.up(trx)
      expect(await owners(trx)).toEqual(settled)
      await sql`ROLLBACK TO applied`.execute(trx)
      // The connection was the only thing that said whose the source is.
      await sql`DELETE FROM integration_external_systems WHERE id = 'one'`.execute(trx)
      await expect(migration.down(trx)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/cannot be derived again/) })
      await sql`ROLLBACK TO applied`.execute(trx)
      expect(await owners(trx)).toEqual(settled)
    })
  }, 60_000)

  it('gives a source back to the tenant it had before when that is decided later', () => db.transaction().execute(async trx => {
    const { a, b } = fx.orgs
    await sql`SAVEPOINT untouched`.execute(trx)
    await sql`INSERT INTO data_sources (id, name, type, config, owner_id, tenant_id)
      VALUES ('returned', 'returned', 'postgres', '{}', 'unknown', ${a})`.execute(trx)
    const decide = async (org: string) => {
      await sql`DELETE FROM org_backfill_evidence WHERE row_id = 'returned' AND level = 'disposition'`.execute(trx)
      await sql`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
        VALUES ('data_sources', 'returned', ${org}, 'review', 'disposition', 'test')`.execute(trx)
      await migration.applyRootTableVerdicts(trx)
    }
    const state = async () => (await sql`SELECT d.tenant_id, d.tenant_before, v.org_id AS verdict FROM data_sources d
      LEFT JOIN org_backfill_verdict v ON v.table_name = 'data_sources' AND v.row_id = d.id WHERE d.id = 'returned'`.execute(trx)).rows[0]
    const save = () => sql`UPDATE data_sources SET tenant_id = ${a} WHERE id = 'returned'`.execute(trx)
    await decide(b)
    expect(await state()).toEqual({ tenant_id: b, tenant_before: a, verdict: b })
    // Compatibility mode reads and saves the tenant from before: that is no decision.
    await save()
    expect(await state()).toEqual({ tenant_id: b, tenant_before: a, verdict: b })
    await decide(a)
    expect(await state()).toEqual({ tenant_id: a, tenant_before: null, verdict: a })
    await save()
    await migration.applyRootTableVerdicts(trx)
    expect(await state()).toEqual({ tenant_id: a, tenant_before: null, verdict: a })
    await decide(b)
    expect(await state()).toEqual({ tenant_id: b, tenant_before: a, verdict: b })
    await sql`ROLLBACK TO untouched`.execute(trx)
  }))

  it('gives a source of a single-organization deployment to that organization, also when it goes back and comes again', async () => {
    const scratch = await createMigratedScratchDatabase(url!, 'rootsingle')
    const single = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: scratch.url, max: 2 }) }) })
    try {
      await sql`INSERT INTO data_sources (id, name, type, config, owner_id) VALUES ('plain', 'plain', 'postgres', '{}', 'unknown')`.execute(single)
      const state = async () => (await sql`SELECT d.tenant_id, d.tenant_backfilled,
          (SELECT string_agg(source, ',') FROM org_backfill_evidence WHERE table_name = 'data_sources' AND row_id = d.id) AS sources
        FROM data_sources d WHERE d.id = 'plain'`.execute(single)).rows
      expect(await state()).toEqual([{ tenant_id: 'default', tenant_backfilled: true, sources: null }])
      const { takeBack, apply } = orgMigrationAlone(single, migration)
      await takeBack()
      await apply()
      const given = [{ tenant_id: 'default', tenant_backfilled: true, sources: 'single_org' }]
      expect(await state()).toEqual(given)
      await migration.applyRootTableVerdicts(single)
      expect(await state()).toEqual(given)
    } finally {
      await single.destroy()
      await scratch.drop()
    }
  }, 300_000)

  it('keeps the former binding rules for a tenantless legacy source in compatibility mode', async () => {
    mode.strict = false
    try {
      const manager = new DataSourceManager()
      await manager.initialize(db)
      const facade = createDataSourcePluginFacade(() => manager)
      const binding = { principal: fx.users.aMember, tenantId: fx.orgs.b, runAs: 'owner' as const }
      await expect(facade.resolveConnectionRegistration('home', binding)).resolves.toMatchObject({ tenantId: null })
      // So does a source whose tenant was replaced: it goes on with the one it had.
      expect(manager.getScope('unregistered')?.tenantId).toBe('no-such-org')
      await query("UPDATE data_sources SET tenant_id = 'no-such-org', name = 'saved again' WHERE id = 'unregistered'")
      expect((await query("SELECT tenant_id, tenant_before FROM data_sources WHERE id = 'unregistered'")).rows)
        .toEqual([{ tenant_id: fx.orgs.a, tenant_before: 'no-such-org' }])
      await expect(facade.resolveConnectionRegistration('home', { ...binding, runAs: 'service', tenantId: fx.orgs.a }))
        .rejects.toThrow('not found')
    } finally { mode.strict = true }
  })

  it('keeps the empty namespace in compatibility and counts it until disposal', async () => {
    expect(await blockers('meta_multitable_custom_templates')).toMatchObject({ checked: true, unattributed: '1' })
    mode.strict = false
    try {
      expect(await getCustomTemplate(query, null, 'unscoped', fx.users.aAdmin)).toMatchObject({ id: 'unscoped' })
    } finally { mode.strict = true }
    expect(await getCustomTemplate(query, null, 'unscoped', fx.users.aAdmin)).toBeNull()
    expect(await listCustomTemplates(query, null, fx.users.aAdmin)).toEqual([])
    expect(await softDeleteCustomTemplate(query, null, 'unscoped', fx.users.aAdmin)).toBe(false)
  })

  it('keeps private, sheet and organization scope distinct across migration and enforcement', async () => {
    expect(before).toEqual({
      mine: ['org', 'private'], onSheet: ['org', 'private', 'sheet'], peer: ['org', 'sheet'],
      manual: ['sent', 'Not authorized', 'sent', 'Not authorized', 'sent', 'Not authorized'],
      server: [false, false, true], calls: 4,
    })
    mode.strict = false
    try { expect(await destinationRights()).toEqual(before) } finally { mode.strict = true }
    expect(await destinationRights()).toEqual(before)
    expect((await query('SELECT id, owner_org_id FROM dingtalk_group_destinations ORDER BY id')).rows)
      .toEqual(['org', 'private', 'sheet'].map(id => ({ id, owner_org_id: fx.orgs.a })))
    await expect(query("UPDATE dingtalk_group_destinations SET org_id = $1 WHERE id = 'sheet'", [fx.orgs.a]))
      .rejects.toMatchObject({ constraint: 'dingtalk_group_destinations_scope_exclusive' })
  })

  it('checks ownership before reading, editing, deleting or testing even with the correct scope', async () => {
    const { a, b } = fx.orgs
    const user = fx.users.aMember
    const sheet = fx.objects.a.ids.sheet
    const path = '/api/multitable/dingtalk-groups/org/deliveries'
    for (const actor of ['aMember', 'aAdmin'] as const) expect((await fx.call(actor, 'GET', path)).status).toBe(200)
    for (const actor of ['bMember', 'bAdmin'] as const) {
      expect(await fx.call(actor, 'GET', path, { headers: { 'x-tenant-id': a } })).toMatchObject({ status: 404, code: 'NOT_FOUND' })
    }
    expect((await fx.call('noOrg', 'GET', path)).status).toBe(403)
    sent.mockClear()
    for (const other of [b, undefined]) {
      expect(await groups.listDestinations(user, sheet, undefined, other)).toEqual([])
      expect(await groups.getDestinationById('org', other)).toBeUndefined()
      expect(await groups.listDeliveries('org', 10, other)).toEqual([])
      await expect(groups.updateDestination('private', user, { name: 'other' }, undefined, undefined, other)).rejects.toThrow('Destination not found')
      await expect(groups.testSend('sheet', user, {}, sheet, undefined, other)).rejects.toThrow('Destination not found')
      await expect(groups.deleteDestination('org', user, undefined, a, other)).rejects.toThrow('Destination not found')
      await expect(groups.sendToDestination('org', { tenantId: other })).rejects.toThrow('Destination not found')
    }
    const created = await groups.createDestination(fx.users.bMember, { name: 'new', webhookUrl: 'fake' }, a)
    expect((await query('SELECT owner_org_id FROM dingtalk_group_destinations WHERE id = $1', [created.id])).rows)
      .toEqual([{ owner_org_id: a }])
    for (const [session, scope] of [[a, { sheetId: fx.objects.b.ids.sheet }], [a, { orgId: b }], [undefined, {}]] as const) {
      await expect(groups.createDestination(user, { name: 'other', webhookUrl: 'fake', ...scope }, session))
        .rejects.toThrow('Destination not found')
    }
    await expect(db.transaction().execute(migration.down)).rejects.toThrow(/ownership cannot be recovered/)
    await groups.updateDestination(created.id, fx.users.bMember, { name: 'updated' }, undefined, undefined, a)
    await groups.deleteDestination(created.id, fx.users.bMember, undefined, undefined, a)
  })

  it('says that a destination, its sheet or its organization is not there before it asks for a role', async () => {
    const { a } = fx.orgs
    const groupsPath = '/api/multitable/dingtalk-groups'
    const body = { name: 'other' }
    const ways = (id: string, scope: string) => [
      ['GET', `${groupsPath}?${scope}`], ['GET', `${groupsPath}/${id}/deliveries?${scope}`], ['PATCH', `${groupsPath}/${id}?${scope}`, { body }],
      ['DELETE', `${groupsPath}/${id}?${scope}`], ['POST', `${groupsPath}/${id}/test-send?${scope}`, { body: {} }],
    ] as const
    sent.mockClear()
    for (const actor of ['bMember', 'bAdmin'] as const) {
      // Neither may manage automations on that sheet: the answer is the one to a sheet that nobody has.
      for (const [index, [method, path, options]] of ways('sheet', `sheetId=${fx.objects.a.ids.sheet}`).entries()) {
        const theirs = await fx.call(actor, method, path, options)
        const [, nowhere] = ways('sheet', `sheetId=${randomUUID()}`)[index]!
        expect.soft([theirs.status, theirs.text], `${actor} ${method}`).toEqual([404, (await fx.call(actor, method, nowhere, options)).text])
      }
      for (const [method, path, options] of ways('org', `orgId=${a}`)) {
        const { status, data } = await fx.call(actor, method, path, options)
        expect.soft([status, data.error], `${actor} ${method}`).toEqual([404, { code: 'NOT_FOUND', message: 'Destination not found' }])
      }
    }
    expect((await fx.call('bAdmin', 'POST', groupsPath, { body: { name: 'new', webhookUrl: 'https://example.test/hook', scope: 'org', orgId: a } })).status).toBe(404)
    // The service itself found nothing: one word for it, whatever was asked.
    const missing = randomUUID()
    for (const [method, path, compatible] of [
      ['PATCH', `${groupsPath}/${missing}`, 'UPDATE_FAILED'], ['DELETE', `${groupsPath}/${missing}`, 'DELETE_FAILED'],
      ['POST', `${groupsPath}/${missing}/test-send`, 'TEST_SEND_FAILED'], ['DELETE', `/api/multitable/webhooks/${missing}`, 'DELETE_FAILED'],
      ['DELETE', `/api/multitable/api-tokens/${missing}`, 'REVOKE_FAILED'],
    ] as const) {
      const ask = () => fx.call('bMember', method, path, method === 'DELETE' ? {} : { body: method === 'PATCH' ? body : {} })
      const { status, code } = await ask()
      expect.soft([status, code], `${method} ${path}`).toEqual([404, 'NOT_FOUND'])
      mode.strict = false
      try { expect.soft((await ask()).code, `compatibility ${method} ${path}`).toBe(compatible) } finally { mode.strict = true }
    }
    expect(sent).not.toHaveBeenCalled()
    expect((await query('SELECT id, name, owner_org_id FROM dingtalk_group_destinations ORDER BY id')).rows)
      .toEqual(['org', 'private', 'sheet'].map(id => ({ id, name: id, owner_org_id: a })))
  })

  it('treats a relay from another organization as a missing destination and sends nothing', async () => {
    const { a, b } = fx.orgs
    sent.mockClear()
    const relay = (tenantId: string, destination: string) => sendStockPreparationHandoffNotificationToDestinations(groups, {
      tenantId, destinationIds: [destination], title: 'handoff', body: 'notice',
    })
    expect(await relay(b, 'org')).toEqual(await relay(b, 'missing'))
    // A group of A that is shared with B is missing for both.
    await query("UPDATE dingtalk_group_destinations SET org_id = $1 WHERE id = 'org'", [b])
    try {
      for (const tenant of [a, b]) expect(await relay(tenant, 'org')).toEqual(await relay(tenant, 'missing'))
    } finally {
      await query("UPDATE dingtalk_group_destinations SET org_id = $1 WHERE id = 'org'", [a])
    }
    expect(sent).not.toHaveBeenCalled()
    expect(await relay(a, 'org')).toEqual({ delivered: 1, failed: 0 })
    expect(await groups.listDeliveries('org', 10, a)).not.toHaveLength(0)
  })

  it('reports an unusable handoff destination for another organization or a suspended sender', async () => {
    const requirePlugin = createRequire(import.meta.url)
    const plugin = '../../../../plugins/plugin-integration-core'
    const { mountProjectSheetRoutes, makeMemoryDb, call } = requirePlugin(plugin + '/__tests__/support/stock-preparation-project-sheet-harness.cjs')
    const { createStockPreparationHandoffStore } = requirePlugin(plugin + '/lib/stock-preparation-handoff-store.cjs')
    const { a, b } = fx.orgs
    const projectNo = 'SYN-HANDOFF'
    const id = fx.users.aAdmin
    const other = await groups.createDestination(fx.users.bAdmin, { name: 'group', scope: 'org', orgId: b, webhookUrl: 'fake' }, b)
    const advance = async (destination: string) => {
      const h = mountProjectSheetRoutes({
        tenantId: a, projectNo,
        configExtras: {
          stockPreparationHandoff: {
            tenantId: a,
            steps: [{ key: 'prep_entry', handlerUserIds: [id] }, { key: 'process', handlerUserIds: [fx.users.aMember] }],
            notify: { groupDestinationId: destination }, terminal: { groupDestinationIds: [destination] },
          },
        },
        serviceExtras: {
          stockPreparationHandoffStore: createStockPreparationHandoffStore({ db: makeMemoryDb() }),
          stockPreparationHandoffNotifier: {
            sendToDestinations: (notice: StockPreparationHandoffNotification) =>
              sendStockPreparationHandoffNotificationToDestinations(groups, notice),
          },
        },
      })
      try {
        const { sheetId, objectId } = h.seedRegistryRow()
        const field = h.provisioning.getFieldId(h.staging, objectId, 'projectNo')
        await h.records.createRecord({ sheetId, data: { [field]: projectNo } })
        const asWho = { user: { id, tenantId: a, role: 'admin' }, authenticatedTenantId: a }
        // The write is bound to the registration the page has shown.
        const shown = await call(h.routes, 'GET', '/api/integration/stock-preparation/handoff', { ...asWho, query: { projectNo } })
        const reply = await call(h.routes, 'POST', '/api/integration/stock-preparation/handoff/advance', {
          ...asWho, body: { projectNo, fromStepKey: 'prep_entry', expectedTargetId: shown.body.data.expectedTargetId },
        })
        expect(reply.body, JSON.stringify(reply.body)).toMatchObject({ ok: true, data: { changed: true } })
        return reply.body.data
      } finally { h.restore() }
    }
    sent.mockClear()
    const refused = await advance(other.id)
    expect(refused).toMatchObject({ notified: false, notifyOutcome: 'failed' })
    expect(refused).toEqual(await advance('missing'))
    expect(sent).not.toHaveBeenCalled()
    expect(await groups.listDeliveries(other.id, 10, b)).toEqual([])
    expect(await advance('org')).toMatchObject({ notified: true, notifyOutcome: 'sent' })
    expect(sent).toHaveBeenCalledOnce()
    expect((await fx.call('aAdmin', 'POST', `/api/admin/orgs/${b}/suspend`)).status).toBe(200)
    try {
      await expect(groups.sendToDestination(other.id, { tenantId: b })).rejects.toThrow('Destination not found')
      expect(sent).toHaveBeenCalledOnce()
    } finally {
      expect((await fx.call('aAdmin', 'POST', `/api/admin/orgs/${b}/resume`)).status).toBe(200)
    }
  })

  it('recovers notices and flows only for active organizations owning the batch sheet', async () => {
    const client = await fx.db.connect()
    const q = (text: string, params?: unknown[]) => client.query(text, params)
    await q('BEGIN')
    try {
      const { a, b } = fx.orgs
      const seed = async (tenant: string, sheet: string, actor: string) => {
        const op = operation(randomUUID(), actor, sheet)
        const batch = await createBatch(q, op, {
          tenant, sheet, view: 'view', project: 'SYN-HANDOFF', records: [],
          steps: [{ key: 'prep_entry', handlerUserIds: [actor] }, { key: 'process', handlerUserIds: [actor] }],
        })
        await q(`INSERT INTO stock_prep_row_handoff_flows
          (id,batch_id,actor_id,phase,attempt_no,config,form_data,template_id,template_version_id,published_definition_id,status)
          VALUES ($1,$2,$3,'entry',1,'{}','{}',$1,$1,$1,'pending')`, [op.id, batch, actor])
        return { op, batch: await loadBatch(q, sheet, tenant, batch) }
      }
      const local = await seed(a, fx.objects.a.ids.sheet!, fx.users.aMember)
      const foreign = await seed(a, fx.objects.b.ids.sheet!, fx.users.aAdmin)
      const inactive = await seed(b, fx.objects.b.ids.sheet!, fx.users.bMember)
      await q(`UPDATE orgs SET status='suspended' WHERE org_id=$1`, [b])
      await q(`UPDATE stock_prep_row_handoff_notices SET changed_at=now()-interval '1 minute'`)
      const deliver = vi.fn()
      await recoverHandoffNotices(q, deliver)
      expect.soft(deliver.mock.calls.map(([, id]) => id)).toEqual([local.op.id])
      const transaction = vi.fn(async (run: (query: typeof q) => Promise<void>) => run(q))
      await reconcileHandoffFlows({ query: q, transaction, authorize: vi.fn(), release: vi.fn() })
      expect.soft(transaction).toHaveBeenCalledOnce()
      expect.soft((await q(`SELECT error_code FROM stock_prep_row_handoff_flows WHERE status<>'pending'`)).rows).toEqual([])
      for (const { op, batch } of [foreign, inactive]) await deliverHandoffNotices(q, op.id, batch)
      expect((await q(`SELECT status FROM stock_prep_row_handoff_notices WHERE status<>'pending'`)).rows).toEqual([])
    } finally {
      await q('ROLLBACK')
      client.release()
    }
  })

  it('hides a group whose scope disagrees with its owner from automation history', async () => {
    const { a, b } = fx.orgs
    const rule = fx.objects.a.ids.rule!
    await query(`INSERT INTO dingtalk_group_deliveries (id, destination_id, source_type, subject, content, success, automation_rule_id)
      SELECT 'history-' || id, id, 'automation', 'subject', 'content', true, $1
        FROM dingtalk_group_destinations WHERE id IN ('org', 'sheet')`, [rule])
    const seen = async (org?: string) =>
      (await listAutomationDingTalkGroupDeliveries(query, rule, 50, org)).map(row => row.destinationId).sort()
    expect(await seen(a)).toEqual(['org', 'sheet'])
    for (const other of [b, undefined]) expect(await seen(other)).toEqual([])
    for (const [id, scope, own, foreign, rest] of [
      ['sheet', 'sheet_id', fx.objects.a.ids.sheet, fx.objects.b.ids.sheet, 'org'], ['org', 'org_id', a, b, 'sheet'],
    ] as const) {
      await query(`UPDATE dingtalk_group_destinations SET ${scope} = $1 WHERE id = $2`, [foreign, id])
      try {
        expect(await seen(a)).toEqual([rest])
        expect(await groups.getDestinationById(id, a)).toBeUndefined()
      } finally {
        await query(`UPDATE dingtalk_group_destinations SET ${scope} = $1 WHERE id = $2`, [own, id])
      }
    }
  })

  it('hands out destinations and sources a page at a time, and asks a few connections at once', async () => {
    const { a } = fx.orgs
    const user = fx.users.aMember
    await query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by)
      SELECT 'paged-' || n, 'paged', 'fake', $1 FROM generate_series(1, 201) n`, [user])
    try {
      const page = async (route: string) => {
        const { data } = await fx.call('aMember', 'GET', '/api/multitable/dingtalk-groups' + route)
        return [data.data.destinations.length, data.data.hasMore]
      }
      expect(await page('')).toEqual([200, true])
      expect(await page('?pageSize=9999')).toEqual([200, true])
      expect((await page('?page=2'))[1]).toBe(false)
    } finally { await query("DELETE FROM dingtalk_group_destinations WHERE name = 'paged'") }

    // Sources that could not be loaded are a list of their own beside the others, and say themselves how it goes on.
    // The fixture loads the server afresh: its manager is found the same way.
    const { getDataSourceManager } = await import('../../src/routes/data-sources')
    const { loadFailures, scopes } = getDataSourceManager() as unknown as { loadFailures: Map<string, unknown>; scopes: Map<string, object> }
    const own = fx.objects.b.ids.dataSource!
    const scopeOfOwn = scopes.get(own)!
    const failed = Array.from({ length: 5 }, (_, n) => 'failed-' + n)
    for (const id of failed) {
      loadFailures.set(id, { reason: 'load_failed', ownerId: fx.users.bMember, workspaceId: null, tenantId: fx.orgs.b, scopeKind: 'private', name: id, type: 'postgres' })
    }
    try {
      const page = async (route: string) => {
        const { items, total, hasMore, loadFailed, loadFailedTotal, loadFailedHasMore } = (await fx.call('bMember', 'GET', '/api/data-sources' + route)).data.data
        return [items.length, total, hasMore, loadFailed?.map((source: { id: string }) => source.id), loadFailedTotal, loadFailedHasMore]
      }
      expect(await page('?pageSize=2')).toEqual([1, 1, false, failed.slice(0, 2), 5, true])
      expect(await page('?pageSize=2&page=2')).toEqual([0, 1, false, failed.slice(2, 4), 5, true])
      expect(await page('?pageSize=2&page=3')).toEqual([0, 1, false, failed.slice(4), 5, false])
      expect(await page('?pageSize=2&page=4')).toEqual([0, 1, false, undefined, 5, false])
      // Somebody who has none but those.
      scopes.set(own, { ...scopeOfOwn, ownerId: 'unknown' })
      expect(await page('?pageSize=3')).toEqual([0, 0, false, failed.slice(0, 3), 5, true])
      expect(await page('?pageSize=3&page=2')).toEqual([0, 0, false, failed.slice(3), 5, false])
    } finally {
      scopes.set(own, scopeOfOwn)
      for (const id of failed) loadFailures.delete(id)
    }

    const manager = new DataSourceManager()
    let asked = 0
    let most = 0
    const adapter = {
      isConnected: () => true,
      testConnection: async () => { asked += 1; most = Math.max(most, asked); await new Promise(next => setTimeout(next, 20)); asked -= 1; return true },
    }
    const inside = manager as unknown as { adapters: Map<string, unknown>; scopes: Map<string, unknown> }
    for (let n = 0; n < 45; n += 1) {
      inside.adapters.set('s' + n, adapter)
      inside.scopes.set('s' + n, { ownerId: user, workspaceId: null, tenantId: a, scopeKind: 'private' })
    }
    const actor = { userId: user, tenantId: a }
    expect([...(await manager.healthCheck({ actor }, { limit: 20, offset: 40 })).keys()]).toEqual(['s40', 's41', 's42', 's43', 's44'])
    expect(most).toBe(5)
  })

  it('asks at most twenty connections for one page of their health, whatever size the request names', async () => {
    const { getDataSourceManager } = await import('../../src/routes/data-sources')
    const { adapters, scopes } = getDataSourceManager() as unknown as { adapters: Map<string, unknown>; scopes: Map<string, unknown> }
    const testConnection = vi.fn(async () => true)
    const ids = Array.from({ length: 25 }, (_, n) => 'health-' + n)
    for (const id of ids) {
      adapters.set(id, { isConnected: () => true, testConnection })
      scopes.set(id, { ownerId: fx.users.bMember, workspaceId: null, tenantId: fx.orgs.b, scopeKind: 'private' })
    }
    try {
      const page = async (route: string): Promise<string[]> => {
        const reply = await fx.call('bMember', 'GET', '/api/data-sources/health' + route)
        expect(reply.status, reply.text).toBe(200)
        return reply.data.data.items.map((item: { id: string }) => item.id)
      }
      const [first, second] = [await page('?pageSize=9999'), await page('?pageSize=9999&page=2')]
      expect(first).toHaveLength(20)
      expect(await page('')).toEqual(first)
      expect([...first, ...second].filter(id => id.startsWith('health-')).sort()).toEqual([...ids].sort())
    } finally {
      for (const id of ids) { adapters.delete(id); scopes.delete(id) }
    }
  })

  it('refuses a rule outside the destination organization as missing even for the private creator', async () => {
    const executor = new AutomationExecutor({ eventBus: new EventBus(), queryFn: query, fetchFn: sent })
    const run = (set: 'a' | 'b', destination = 'private', createdBy = fx.users.aMember) => {
      const { rule, sheet, record } = fx.objects[set].ids
      return executor.execute({
        id: rule!, name: 'send', sheetId: sheet!, trigger: { type: 'record.created', config: {} },
        actions: [{ type: 'send_dingtalk_group_message', config: { destinationIds: [destination], titleTemplate: 'Title', bodyTemplate: 'Body' } }],
        enabled: true, createdBy, createdAt: new Date().toISOString(),
      }, { sheetId: sheet, recordId: record, actorId: fx.users.aMember, data: {} })
    }
    sent.mockClear()
    const refused = await run('b')
    expect(refused.steps[0]?.output ?? {}).not.toHaveProperty('failureAlert')
    expect(refused.steps[0]).toMatchObject({ status: 'failed', error: 'DingTalk destinations not found: private' })
    expect(sent).not.toHaveBeenCalled()
    expect((await run('a')).steps[0]).toMatchObject({ status: 'success' })
    expect(sent).toHaveBeenCalledOnce()
    // A group of this organization that is shared with another one: a member of that one reached it by the share alone.
    await query("UPDATE dingtalk_group_destinations SET org_id = $1 WHERE id = 'org'", [fx.orgs.b])
    sent.mockClear()
    try {
      expect((await run('a', 'org', fx.users.bMember)).steps[0]).toMatchObject({ status: 'failed', error: 'DingTalk destinations not found: org' })
      expect(sent).not.toHaveBeenCalled()
    } finally {
      await query("UPDATE dingtalk_group_destinations SET org_id = $1 WHERE id = 'org'", [fx.orgs.a])
    }
    expect((await run('a', 'org')).steps[0]).toMatchObject({ status: 'success' })
  })

  it('confines data-source management and both forms of reference counting to the acting organization', async () => {
    const { a, b } = fx.orgs
    const id = fx.objects.a.ids.dataSource!
    const owner = fx.users.aMember
    const path = '/api/data-sources/' + id
    for (const actor of ['aMember', 'aAdmin'] as const) expect((await fx.call(actor, 'GET', path)).status).toBe(200)
    for (const actor of ['bMember', 'bAdmin'] as const) {
      expect(await fx.call(actor, 'GET', path, { headers: { 'x-tenant-id': a } })).toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect((await fx.call(actor, 'GET', '/api/data-sources')).text).not.toContain(id)
    }
    expect((await fx.call('noOrg', 'GET', path)).status).toBe(403)
    await query(`INSERT INTO integration_external_systems (id, name, tenant_id, connection_id, config, role, kind)
      SELECT k || t, k || t, t, CASE WHEN k = 'canonical' THEN $1 ELSE NULL END,
        jsonb_build_object('dataSourceId', $1::text, 'dataSourceOwnerId', $2::text), 'source', 'data-source:sql-readonly'
      FROM unnest($3::text[]) t CROSS JOIN unnest(ARRAY['canonical','pointer']) k`, [id, owner, [a, b]])
    const manager = new DataSourceManager()
    await manager.initialize(db)
    expect(await manager.countExternalSystemReferences(id)).toBe(2)
    expect((await manager.countExternalSystemReferencesByIds([id])).get(id)).toBe(2)
    await withDataSourceRequestOrg(b, async () => {
      expect(await manager.countExternalSystemReferences(id)).toBe(0)
      expect((await manager.countExternalSystemReferencesByIds([id])).get(id)).toBe(0)
    })
    const facade = createDataSourcePluginFacade(() => manager)
    expect(await facade.describe(id, owner, a)).toMatchObject({ id })
    await expect(facade.describe(id, owner, b)).rejects.toThrow()
    await expect(facade.assertReferenceable(id, owner)).rejects.toThrow()

    // The owner may point the source elsewhere until somebody of the own organization shares a system on it.
    const share = (tenant: string) => query(`INSERT INTO integration_connection_shares
      (id, tenant_id, system_id, owner_id, connection_id, scope) VALUES ($1, $1, 'canonical' || $1, $2, $3, 'tenant')`, [tenant, owner, id])
    const move = async (database: string) =>
      (await fx.call('aMember', 'PUT', path, { body: { connection: { host: '127.0.0.1', port: 1, database } } })).status
    await share(b)
    expect(await move('one')).toBe(200)
    await share(a)
    expect(await move('two')).toBe(409)
  })

  it('does not overwrite a concurrent creation by another organization', async () => {
    const id = randomUUID()
    const session = await fx.db.connect()
    try {
      await session.query('BEGIN')
      await session.query(`INSERT INTO data_sources (id, name, type, config, owner_id, tenant_id)
        VALUES ($1, $1, 'postgres', '{}', $2, $3)`, [id, fx.users.bMember, fx.orgs.b])
      const created = new DataSourceManager({ db }).addDataSource(
        { id, name: id, type: 'postgres', connection: {} }, { tenantId: fx.orgs.a, ownerId: fx.users.aMember },
      ).then(() => 'created', (error: Error) => error.message)
      await vi.waitFor(async () => expect((await query(`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rowCount).toBe(1), 20_000)
      await session.query('COMMIT')
      expect(await created).toContain('already exists')
    } finally { session.release() }
    expect((await query('SELECT tenant_id, owner_id FROM data_sources WHERE id = $1', [id])).rows)
      .toEqual([{ tenant_id: fx.orgs.b, owner_id: fx.users.bMember }])
  })

  it('fills and checks the organization in the database for a writer that names none or a wrong one', async () => {
    const { a, b } = fx.orgs
    /** Runs `write` on a state that the checks of the switch do not allow here, and takes both back. */
    const given = async (state: string, write: string, values: unknown[] = []) => {
      const client = await fx.db.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(state)
        await client.query('SET LOCAL session_replication_role = origin')
        return (await client.query(write, values)).rows[0]
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    }
    const source = `INSERT INTO data_sources (id, name, type, config, owner_id, tenant_id)
      VALUES ('new', 'new', 'postgres', '{}', $1, $2) RETURNING tenant_id, tenant_backfilled`
    const destination = `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, org_id)
      VALUES ('new', 'new', 'fake', $1, $2) RETURNING owner_org_id`
    // Two organizations: only the scope and the home of the creator say whose it is.
    expect(await given('', destination, ['unknown', b])).toEqual({ owner_org_id: b })
    expect(await given('', destination, [fx.users.bMember, null])).toEqual({ owner_org_id: b })
    expect(await given('', source, ['unknown', null])).toEqual({ tenant_id: null, tenant_backfilled: false })
    const single = `DELETE FROM orgs WHERE org_id <> 'default'`
    expect(await given(single, destination, ['unknown', null])).toEqual({ owner_org_id: 'default' })
    expect(await given(single, source, ['unknown', null])).toEqual({ tenant_id: 'default', tenant_backfilled: true })
    // An older image writes the empty tenant that it knows. Only a source that it creates anew under the id loses the backfill.
    const older = `UPDATE data_sources SET tenant_id = NULL, deleted_at = NULL WHERE id = 'home' RETURNING tenant_id, tenant_backfilled`
    expect(await given('', older)).toEqual({ tenant_id: a, tenant_backfilled: true })
    expect(await given(`UPDATE data_sources SET deleted_at = now() WHERE id = 'home'`, older)).toEqual({ tenant_id: null, tenant_backfilled: false })
    const enforcing = `UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'isolation'`
    const closed = `${enforcing}; UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = '${b}'`
    for (const [state, write, org, constraint] of [
      [enforcing, source, 'unregistered', 'org_not_registered'], [closed, source, b, 'org_closed'], [closed, destination, b, 'org_closed'],
    ] as const) await expect(given(state, write, ['unknown', org])).rejects.toMatchObject({ constraint })
    // An install belongs to the organization of its base.
    const install = `INSERT INTO meta_multitable_template_installs (scope_digest, actor_id, tenant_id, template_id, base_id, response)
      VALUES ('new', $1, $2, 'template', '${fx.objects.b.ids.base}', '{}') RETURNING owner_org_id`
    expect(await given(enforcing, install, ['unknown', b])).toEqual({ owner_org_id: b })
    await expect(given(closed, install, ['unknown', b]))
      .rejects.toMatchObject({ code: '23514', constraint: 'org_closed', message: 'the organization is closed' })
  })

  it('keeps tenant templates and task links on the record base inside the verified organization', async () => {
    const { mtTemplate, sheet, record } = fx.objects.a.ids
    const path = `/api/multitable/sheets/${sheet}/records/${record}/tasks`
    const dispatch = { body: { title: 'linked task', source: { sheetId: sheet, recordId: record }, dispatchKey: randomUUID() } }
    expect((await fx.call('aMember', 'POST', '/api/tasks', dispatch)).data).toMatchObject({ sourceLinked: true })
    expect((await fx.call('aMember', 'GET', path)).status).toBe(200)
    for (const actor of ['aMember', 'aAdmin'] as const) {
      expect((await fx.call(actor, 'GET', '/api/multitable/templates')).text).toContain(mtTemplate)
    }
    for (const actor of ['bMember', 'bAdmin', 'noOrg'] as const) {
      expect((await fx.call(actor, 'GET', '/api/multitable/templates')).text).not.toContain(mtTemplate)
      expect((await fx.call(actor, 'GET', path)).status).toBe(actor === 'noOrg' ? 403 : 404)
      expect((await fx.call(actor, 'POST', '/api/tasks', dispatch)).code).toBe(actor === 'noOrg' ? 'SESSION_ORG_REQUIRED' : 'SOURCE_NOT_READABLE')
    }
    expect((await query('SELECT org_id FROM task_source_links WHERE record_id = $1', [record])).rows).toEqual([{ org_id: fx.orgs.a }])
  })

  it('stores no template of its own for a request without an organization', async () => {
    const create = (id: string, tenantId: string | null) => createCustomTemplate({
      query, id, tenantId, workspaceId: null, name: id, description: '', category: 'custom', icon: 'table', color: '#000000',
      sheets: [], createdBy: fx.users.aMember, visibility: 'tenant',
    })
    for (const tenantId of [null, '', '  ']) await expect(create('without', tenantId)).rejects.toThrow('A template organization is required')
    const stored = async () => (await query("SELECT id, tenant_id FROM meta_multitable_custom_templates WHERE id IN ('without', 'within')")).rows
    expect(await stored()).toEqual([])
    await create('within', fx.orgs.a)
    expect(await stored()).toEqual([{ id: 'within', tenant_id: fx.orgs.a }])
    await query("DELETE FROM meta_multitable_custom_templates WHERE id = 'within'")
  })

  it('does not count an install whose base went to another organization while it was carried out', async () => {
    const { a, b } = fx.orgs
    const client = await fx.db.connect()
    try {
      await client.query('BEGIN')
      await client.query("INSERT INTO meta_bases (id, name, org_id) VALUES ('fresh', 'fresh', $1)", [a])
      const run = (templateId: string, before: { install?: string; entry?: string }) => runDeduplicatedTemplateInstall({
        scope: { tenantId: a, actorId: fx.users.aMember, templateId, workspaceId: null, baseName: null },
        query: async (statement, params) => {
          if (before.entry && statement.includes('INSERT INTO meta_multitable_template_installs')) await client.query(before.entry, [b])
          return client.query(statement, params)
        },
        install: async () => {
          if (before.install) await client.query(before.install, [b])
          return { baseId: 'fresh', sheetIds: [], body: { installed: true } }
        },
      })
      const move = "UPDATE meta_bases SET org_id = $1 WHERE id = 'fresh'"
      await client.query('SAVEPOINT own')
      await expect(run('made elsewhere', { install: move })).rejects.toThrow('Installed base does not belong to the installation organization')
      expect((await client.query("SELECT 1 FROM meta_multitable_template_installs WHERE template_id = 'made elsewhere'")).rows).toEqual([])
      await client.query('ROLLBACK TO SAVEPOINT own')
      await expect(run('moved away', { entry: move })).rejects.toThrow('The installation was not recorded for its organization')
      await client.query('ROLLBACK TO SAVEPOINT own')
      expect(await run('stays', {})).toMatchObject({ replayed: false, baseId: 'fresh' })
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('replays only live installs of the same organization and leaves foreign intents alone', async () => {
    const { a, b } = fx.orgs
    const scope = { tenantId: a, actorId: fx.users.aMember, templateId: fx.objects.a.ids.mtTemplate!, workspaceId: null, baseName: null }
    const digest = buildTemplateInstallScopeDigest(scope)
    const client = await fx.db.connect()
    try {
      await client.query('BEGIN')
      await client.query(`INSERT INTO meta_multitable_template_installs
        (scope_digest, tenant_id, actor_id, template_id, base_id, sheet_ids, response)
        VALUES ($1, $2, $3, $4, $5, ARRAY[$6::text], '{}'), ('expired', $7, $3, $4, $5, ARRAY[$6::text], '{}')`,
      [digest, a, scope.actorId, scope.templateId, fx.objects.b.ids.base, fx.objects.b.ids.sheet, b])
      await client.query("UPDATE meta_multitable_template_installs SET installed_at = now() - interval '1 day' WHERE scope_digest = 'expired'")
      const fresh = { baseId: fx.objects.a.ids.base!, sheetIds: [fx.objects.a.ids.sheet!], body: { installed: true } }
      await expect(runDeduplicatedTemplateInstall({
        scope: { ...scope, templateId: 'foreign-base' }, query: (statement, params) => client.query(statement, params),
        install: async () => ({ ...fresh, baseId: fx.objects.b.ids.base! }),
      })).rejects.toThrow('organization')
      const run = () => runDeduplicatedTemplateInstall({
        scope, query: (statement, params) => client.query(statement, params), install: async () => fresh,
      })
      const rows = async () => (await client.query(`SELECT scope_digest = $1 AS own, tenant_id, owner_org_id
        FROM meta_multitable_template_installs WHERE scope_digest IN ($1, 'expired') ORDER BY 1`, [digest])).rows
      const foreign = { own: false, tenant_id: b, owner_org_id: b }
      // The same intent once made a base that belongs to another organization by now: carried out again, once.
      expect(await rows()).toEqual([foreign, { own: true, tenant_id: a, owner_org_id: b }])
      expect(await run()).toMatchObject({ replayed: false, baseId: fresh.baseId })
      expect(await rows()).toEqual([foreign, { own: true, tenant_id: a, owner_org_id: a }])
      expect(await run()).toMatchObject({ replayed: true, body: fresh.body })
      expect(await run()).toMatchObject({ replayed: true, body: fresh.body })
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('knows an install again after the migration, after the way back, and on every further try', async () => {
    const { ids } = fx.objects.a
    const install = vi.fn(async () => ({ baseId: ids.base!, sheetIds: [ids.sheet!], body: { installed: true } }))
    // Before organizations a session may have named no tenant, or one that is not the organization of the base.
    const run = (tenantId: string | null) => runDeduplicatedTemplateInstall({
      scope: { tenantId, actorId: fx.users.aMember, templateId: 'known-again', workspaceId: null, baseName: null }, query, install,
    })
    const tenants = [null, 'no-such-org', fx.orgs.a]
    const all = async () => { for (const tenant of tenants) expect(await run(tenant)).toMatchObject({ body: { installed: true } }) }
    mode.strict = false
    try {
      await takeBack()
      await all()
      expect(install).toHaveBeenCalledTimes(3)
      await all()
      await apply()
      await all()
      await all()
      await takeBack()
      await all()
      expect(install).toHaveBeenCalledTimes(3)
    } finally {
      if (!(await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'data_sources' AND column_name = 'tenant_before'`)).rowCount) await apply()
      mode.strict = true
    }
    expect(await run(fx.orgs.a)).toMatchObject({ replayed: true })
    expect(install).toHaveBeenCalledTimes(3)
    await query("DELETE FROM meta_multitable_template_installs WHERE template_id = 'known-again'")
  }, 60_000)

  it('moves the destination of a sheet and an install along with a base that is assigned anew', async () => {
    const { a, b } = fx.orgs
    const user = fx.users.aMember
    await query("INSERT INTO meta_bases (id, name, org_id) VALUES ('moved', 'moved', $1)", [a])
    await query("INSERT INTO meta_sheets (id, base_id, name) VALUES ('moved', 'moved', 'moved')")
    await query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, sheet_id)
      VALUES ('moved', 'moved', 'fake', $1, 'moved')`, [user])
    await query(`INSERT INTO meta_multitable_template_installs (scope_digest, tenant_id, actor_id, template_id, base_id, response)
      VALUES ('moved', $1, $2, 'template', 'moved', '{}')`, [a, user])
    const state = async () => {
      const { rows } = await query(`SELECT (SELECT owner_org_id FROM dingtalk_group_destinations WHERE id = 'moved') AS destination,
        (SELECT owner_org_id FROM meta_multitable_template_installs WHERE scope_digest = 'moved') AS install`)
      return [rows[0]?.destination, rows[0]?.install,
        (await blockers('dingtalk_group_destinations'))?.drift, (await blockers('meta_multitable_template_installs'))?.drift]
    }
    expect(await state()).toEqual([a, a, '0', '0'])
    await query("UPDATE meta_bases SET org_id = $1 WHERE id = 'moved'", [b])
    expect(await state()).toEqual([a, a, '1', '1'])
    await migration.applyRootTableVerdicts(db)
    expect(await state()).toEqual([b, b, '0', '0'])
    // An assigned tenant is no evidence of its own when the backfill runs again.
    expect((await query(`SELECT source FROM org_backfill_evidence WHERE table_name = 'data_sources' AND row_id = 'legacy'`)).rows)
      .toEqual([{ source: 'connection' }])
  })

  it('blocks switching on missing, conflicting and stale ownership, then freezes the decisions', async () => {
    const setRule = (rule: string, value = 'enforcing') =>
      query("UPDATE org_isolation_rules SET mode = $2, changed_by = 'test' WHERE rule = $1", [rule, value])
    await query(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
      VALUES ('data_sources', 'home', $1, 'review', 'disposition', 'test')`, [fx.orgs.b])
    await expect(db.transaction().execute(migration.down)).rejects.toMatchObject({ code: '55000' })
    await setRule('registry', 'closed')
    await setRule('single_home')
    await setRule('directory_sources')
    await expect(setRule('isolation')).rejects.toMatchObject({ constraint: 'oir_isolation_unattributed' })
    await query("DELETE FROM data_sources WHERE id = 'no-evidence'")
    await expect(setRule('isolation')).rejects.toMatchObject({ constraint: 'oir_isolation_evidence_unresolved' })
    // The source of the fixture is unsettled as well: since the migration, systems of both organizations connect to it.
    await query(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
      VALUES ('data_sources', 'conflict', $1, 'review', 'disposition', 'test'),
             ('data_sources', $2, $1, 'review', 'disposition', 'test'),
             ('meta_multitable_custom_templates', 'unscoped', $1, 'review', 'disposition', 'test')`, [fx.orgs.a, fx.objects.a.ids.dataSource])
    await expect(setRule('isolation')).rejects.toMatchObject({ constraint: 'oir_isolation_evidence_drift' })
    await migration.applyRootTableVerdicts(db)
    await migration.applyRootTableVerdicts(db)
    await setRule('isolation')
    for (const statement of [
      "INSERT INTO data_sources (id, name, type, config, owner_id) VALUES ('none', 'none', 'postgres', '{}', 'unknown')",
      "INSERT INTO meta_multitable_template_installs (scope_digest, actor_id, template_id, base_id, response) VALUES ('none', 'actor', 'template', 'base', '{}')",
      "INSERT INTO meta_multitable_custom_templates (id, name, definition) VALUES ('none', 'none', '{}')",
      "INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by) VALUES ('none', 'none', 'fake', 'unknown')",
    ]) await expect(query(statement)).rejects.toMatchObject({ code: '23502' })
    for (const statement of [
      "UPDATE data_sources SET tenant_id = NULL WHERE id = 'home'",
      "UPDATE meta_multitable_template_installs SET owner_org_id = NULL WHERE scope_digest = 'installed'",
      "UPDATE meta_multitable_custom_templates SET tenant_id = NULL WHERE id = 'unscoped'",
      "UPDATE dingtalk_group_destinations SET owner_org_id = NULL WHERE id = 'sheet'",
    ]) await expect(query(statement)).rejects.toMatchObject({ code: '23514' })
    await expect(db.transaction().execute(migration.down)).rejects.toThrow(/latched/)
  })

  it('carries an intent out again whose expired install was of another organization, once the database enforces', async () => {
    const { a, b } = fx.orgs
    const { base, sheet } = fx.objects.a.ids
    expect((await query("SELECT mode FROM org_isolation_rules WHERE rule = 'isolation'")).rows).toEqual([{ mode: 'enforcing' }])
    const scope = { tenantId: a, actorId: fx.users.aMember, templateId: 'expired-intent', workspaceId: null, baseName: null }
    const digest = buildTemplateInstallScopeDigest(scope)
    // Installs from before organizations: the tenant of the request may be another one than the base has, or none.
    await query(`INSERT INTO meta_multitable_template_installs (scope_digest, tenant_id, actor_id, template_id, base_id, sheet_ids, response, installed_at)
      SELECT d, t, $1, 'expired-intent', x, '{sheet}', '{}', now() - interval '1 day'
        FROM unnest($2::text[], $3::text[], $4::text[]) AS old (d, t, x)`,
    [scope.actorId, [digest, 'no-tenant', 'unregistered-tenant', 'of-other'], [a, null, 'no-such-org', a],
      [fx.objects.b.ids.base, base, base, fx.objects.b.ids.base]])
    const install = vi.fn(async () => ({ baseId: base!, sheetIds: [sheet!], body: { installed: true } }))
    const run = () => db.transaction().execute(trx => runDeduplicatedTemplateInstall({
      scope, install, query: async (text, params = []) => ({ rows: (await trx.executeQuery(CompiledQuery.raw(text, params))).rows }),
    }))
    const rows = async () => (await query(`SELECT scope_digest, tenant_id, owner_org_id FROM meta_multitable_template_installs
      WHERE template_id = 'expired-intent' ORDER BY scope_digest = $1 DESC, scope_digest`, [digest])).rows
    const other = { scope_digest: 'of-other', tenant_id: a, owner_org_id: b }
    try {
      expect((await rows())[0]).toEqual({ scope_digest: digest, tenant_id: a, owner_org_id: b })
      expect(await run()).toMatchObject({ replayed: false, baseId: base })
      // The old installs of the organization are cleared by whose they are, not by the tenant they name.
      expect(await rows()).toEqual([{ scope_digest: digest, tenant_id: a, owner_org_id: a }, other])
      for (let again = 0; again < 2; again += 1) expect(await run()).toMatchObject({ replayed: true, body: { installed: true } })
      expect(install).toHaveBeenCalledTimes(1)
      // Once more after its own window: the row of the same organization makes room as well.
      await query("UPDATE meta_multitable_template_installs SET installed_at = now() - interval '1 day' WHERE scope_digest = $1", [digest])
      expect(await run()).toMatchObject({ replayed: false })
      expect(await run()).toMatchObject({ replayed: true })
      expect(await rows()).toEqual([{ scope_digest: digest, tenant_id: a, owner_org_id: a }, other])
      // The owner of an install stays what it is.
      await expect(query('UPDATE meta_multitable_template_installs SET base_id = $2 WHERE scope_digest = $1', [digest, fx.objects.b.ids.base]))
        .rejects.toMatchObject({ constraint: 'org_id_immutable' })
    } finally { await query("DELETE FROM meta_multitable_template_installs WHERE template_id = 'expired-intent'") }
  })
})
