import { randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import express from 'express'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as groups from '../../src/db/migrations/zzzz20261229231000_org_member_groups'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { expectDownRefused, expectMigrationGivesUp } from '../helpers/org-migrations-after'
import { usePinnedServer } from '../utils/pinned-server'

const strict = vi.hoisted(() => ({ value: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...(await original<typeof import('../../src/org/multi-org-mode')>()),
  isMultiOrgStrict: () => strict.value,
  isRequestStrict: () => strict.value,
}))
vi.mock('../../src/integrations/dingtalk/client', async (original) => ({
  ...(await original<typeof import('../../src/integrations/dingtalk/client')>()),
  fetchDingTalkAppAccessToken: async () => 'test',
  listDingTalkDepartments: async (_token: string, parent: string) =>
    parent === '1' ? [{ id: 'dept', parentId: parent, name: 'Department', order: 0, source: {} }] : [],
  getDingTalkDepartmentDetail: async () => ({ deptManagerUserIdList: [] }),
  listDingTalkDepartmentUsers: async (_token: string, id: string) => ({
    users: id === 'dept' ? ['sync-active', 'sync-inactive'].map(userId => ({ userId, departmentIds: [id] })) : [],
    nextCursor: null, hasMore: false,
  }),
  getDingTalkUserDetail: async (_token: string, userId: string) => ({
    userId, name: userId, unionId: userId, departmentIds: ['dept'], source: {},
  }),
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-member-groups.db.test.ts requires DATABASE_URL')
const suite = baseUrl ? describe : describe.skip
const root = '/api/admin/role-delegation'
const namespace = 'stock-prep'

suite('member groups belong to one organization', () => {
  const server = usePinnedServer()
  let scratch: MigratedScratchDatabase
  let pool: Pool
  let db: Kysely<unknown>
  const tokens = new Map<string, string>()
  const q = async (statement: string, params?: unknown[]): Promise<Record<string, unknown>[]> =>
    (await pool.query(statement, params)).rows
  const rule = (name: string, mode: string) =>
    q(`UPDATE org_isolation_rules SET mode = $2, changed_by = 'test' WHERE rule = $1`, [name, mode])
  const enforce = () => rule('isolation', 'enforcing')
  const get = (actor: string, path: string) =>
    request(server.url()).get(root + path).auth(tokens.get(actor)!, { type: 'bearer' })
  const post = (actor: string, path: string, body: Record<string, unknown>) =>
    request(server.url()).post(root + path).auth(tokens.get(actor)!, { type: 'bearer' }).send(body)

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(baseUrl!, 'membergroups', { authorizationOperations: true })
    vi.stubEnv('DATABASE_URL', scratch.url)
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    pool = new Pool({ connectionString: scratch.url, max: 6 })
    // PostgreSQL 14 grants CREATE to PUBLIC by default. The operation fence requires trusted schema owners.
    await pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
    db = new Kysely({ dialect: new PostgresDialect({ pool }) })
    const { adminUsersRouter } = await import('../../src/routes/admin-users')
    const app = express()
    app.use(express.json())
    app.use(adminUsersRouter())
    server.setApp(app)
  }, 300_000)

  afterAll(async () => {
    await (await import('../../src/integration/db/connection-pool')).poolManager.close()
    await db?.destroy()
    vi.unstubAllEnvs()
    await scratch?.drop()
  }, 60_000)

  it('backfills and fills an unmarked group only in a single-organization deployment', async () => {
    await db.transaction().execute(async trx => {
      await sql`SAVEPOINT seeded`.execute(trx)
      await groups.down(trx)
      await sql`INSERT INTO platform_member_groups (name) VALUES ('old')`.execute(trx)
      await groups.up(trx)
      await sql`INSERT INTO platform_member_groups (name) VALUES ('new')`.execute(trx)
      expect((await sql`SELECT name, org_id FROM platform_member_groups ORDER BY name`.execute(trx)).rows)
        .toEqual([{ name: 'new', org_id: 'default' }, { name: 'old', org_id: 'default' }])
      expect((await sql`SELECT source FROM org_backfill_evidence WHERE table_name = 'platform_member_groups'`.execute(trx)).rows)
        .toEqual([{ source: 'single_org' }])
      await sql`ROLLBACK TO seeded`.execute(trx)
    })
  })

  it('gives up when another transaction keeps the table', () => expectMigrationGivesUp(db, groups, 'platform_member_groups'), 60_000)

  it('does not go back once the data is latched, a switch was moved or somebody decided an ownership', () =>
    expectDownRefused(db, groups, 'member groups', { table: 'platform_member_groups', migration: 'member-groups' }), 60_000)

  describe('two organizations', () => {
    const local = randomUUID()
    const foreign = randomUUID()
    const integration = randomUUID()
    const actors = [
      ['owner', 'default', 'admin'], ['admin-b', 'other', 'admin'], ['no-org', null, 'admin'],
      ['member', 'default', 'user'], ['member-b', 'other', 'user'], ['delegate', 'default', 'stock-prep_admin'],
      ['inactive', 'default', 'user'], ['outsider', 'default', 'user'],
    ] as const

    beforeAll(async () => {
      const { authService } = await import('../../src/auth/AuthService')
      await q(`INSERT INTO roles (id, name) VALUES ('admin', 'Admin'), ('user', 'User'),
        ('stock-prep_admin', 'stock-prep admin'), ('stock-prep_puller', 'stock-prep puller') ON CONFLICT DO NOTHING`)
      const password = randomUUID()
      const hash = await bcrypt.hash(password, 4)
      for (const [id, org, role] of actors) {
        const email = id + '@example.test'
        await q(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
          VALUES ($1, $1, $2, $1, $3, $4, $5, true, 'activated')`, [id, email, hash, role === 'admin' ? 'admin' : 'user', role === 'admin'])
        if (org) await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)', [id, org, id !== 'inactive'])
        await q('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [id, role])
        if (id === 'inactive') continue
        const session = await authService.login(email, password, { multiOrgStrict: true })
        if (!session) throw new Error('fixture sign-in failed for ' + id)
        tokens.set(id, session.token)
      }
      await q(`INSERT INTO directory_integrations (id, org_id, provider, name, corp_id, status)
        VALUES ($1, 'other', 'dingtalk', 'Other', 'other', 'active')`, [integration])
    })

    it('uses the integration for projections, the creator for manual groups, and member homes as child evidence', async () => {
      await db.transaction().execute(async trx => {
        await sql`SAVEPOINT seeded`.execute(trx)
        await groups.down(trx)
        await sql`INSERT INTO platform_member_groups (name, description, created_by) VALUES
          ('projected', ${'dingtalk-sync-group:' + integration + ':42'}, 'owner'),
          ('orphan', ${'dingtalk-sync-group:' + randomUUID() + ':1'}, 'owner'),
          ('manual', NULL, 'admin-b'), ('mixed', 'normal', 'owner'), ('child-only', NULL, NULL)`.execute(trx)
        await sql`INSERT INTO platform_member_group_members (group_id, user_id)
          SELECT id, 'member-b' FROM platform_member_groups WHERE name IN ('mixed', 'child-only', 'manual')`.execute(trx)
        await sql`INSERT INTO platform_member_group_members (group_id, user_id)
          SELECT id, 'admin-b' FROM platform_member_groups WHERE name = 'manual'`.execute(trx)
        await groups.up(trx)
        expect((await sql`SELECT g.name, g.org_id, v.verdict FROM platform_member_groups g
          LEFT JOIN org_backfill_verdict v ON v.table_name = 'platform_member_groups' AND v.row_id = g.id::text
          ORDER BY g.name`.execute(trx)).rows).toEqual([
          { name: 'child-only', org_id: null, verdict: 'unassignable' },
          { name: 'manual', org_id: 'other', verdict: 'assigned' },
          { name: 'mixed', org_id: null, verdict: 'mixed' },
          { name: 'orphan', org_id: null, verdict: null },
          { name: 'projected', org_id: 'other', verdict: 'assigned' },
        ])
        const state = async () => ({
          ...(await sql`SELECT checked, unattributed::int, unresolved::int, drift::int FROM mo.mo_scoped_table_blockers()
            WHERE table_name = 'platform_member_groups'`.execute(trx)).rows[0] as object,
          ...(await sql`SELECT org_id AS projected FROM platform_member_groups WHERE name = 'projected'`.execute(trx)).rows[0] as object,
        })
        const settled = { checked: true, unattributed: 3, unresolved: 2, drift: 0 }
        expect(await state()).toEqual({ ...settled, projected: 'other' })
        // Until the switch a connection may be assigned anew. The switch sees its projections, the backfill moves them.
        await sql`UPDATE directory_integrations SET org_id = 'default' WHERE id = ${integration}`.execute(trx)
        expect(await state()).toEqual({ ...settled, projected: 'other', drift: 1 })
        await sql.raw(groups.APPLY_MEMBER_GROUP_VERDICTS).execute(trx)
        expect(await state()).toEqual({ ...settled, projected: 'default' })
        // Back again while the evidence still says the same; not once a group has an organization nothing else records.
        await sql`SAVEPOINT derivable`.execute(trx)
        await groups.down(trx)
        await sql`ROLLBACK TO derivable`.execute(trx)
        await sql`UPDATE platform_member_groups SET org_id = 'other' WHERE name = 'child-only'`.execute(trx)
        await expect(groups.down(trx)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/cannot be derived again/) })
        await sql`ROLLBACK TO seeded`.execute(trx)
      })
    })

    it('preserves compatibility writes and reads in shadow and keeps both name indexes', async () => {
      strict.value = false
      try {
        await post('no-org', '/member-groups', { name: 'shadow' }).expect(200)
        expect(await q(`SELECT org_id FROM platform_member_groups WHERE name = 'shadow'`)).toEqual([{ org_id: null }])
        await q(`INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, 'Local', 'default'), ($2, 'Foreign', 'other')`, [local, foreign])
        await get('owner', '/member-groups/' + foreign).expect(200)
        await expect(q(`INSERT INTO platform_member_groups (name, org_id) VALUES ('Local', 'other')`))
          .rejects.toMatchObject({ constraint: 'idx_platform_member_groups_name' })
        expect(await q(`SELECT indexname FROM pg_indexes WHERE tablename = 'platform_member_groups'
          AND indexdef LIKE 'CREATE UNIQUE INDEX % (org_id, name)'`)).toEqual([{ indexname: 'idx_platform_member_groups_org_name' }])
      } finally {
        strict.value = true
      }
    })

    /** What the report says about the two name indexes while `change` stands. Afterwards both are back and no probe is left. */
    const namesWhile = async (change: readonly string[], then: () => Promise<void> = async () => {}) => {
      // Loaded here: what it imports reads the address of the database, which is that of the scratch one since the setup.
      const { readStrictModeReadiness } = await import('../../src/org/strict-mode-readiness')
      try {
        // An index that cannot be built concurrently stays behind, not valid: that is what makes one here.
        for (const statement of change) await q(statement).catch((error) => { if (!statement.includes('CONCURRENTLY')) throw error })
        await then()
        return (await readStrictModeReadiness(async (statement, params) => pool.query(statement, params as unknown[]))).memberGroupNamesPerOrganization
      } finally {
        await q('DROP INDEX IF EXISTS idx_platform_member_groups_name, idx_platform_member_groups_org_name')
        await q(`DELETE FROM platform_member_groups WHERE name LIKE 'probe%'`)
        await q('CREATE UNIQUE INDEX idx_platform_member_groups_name ON platform_member_groups(name)')
        await q('CREATE UNIQUE INDEX idx_platform_member_groups_org_name ON platform_member_groups (org_id, name)')
      }
    }
    const withoutOlder = 'DROP INDEX idx_platform_member_groups_name'
    const withoutNew = 'DROP INDEX idx_platform_member_groups_org_name'
    const older = (how: string, where = '') => `CREATE UNIQUE INDEX ${how} idx_platform_member_groups_name ON platform_member_groups (name) ${where}`
    const perOrganization = (how: string, keys = 'org_id, name', where = '') =>
      `CREATE UNIQUE INDEX ${how} idx_platform_member_groups_org_name ON platform_member_groups (${keys}) ${where}`
    const probes = (...orgs: string[]) => `INSERT INTO platform_member_groups (name, org_id) VALUES ${orgs.map(org => `('probe', '${org}')`).join(', ')}`

    it.each<[string, string[], [boolean, boolean]]>([
      ['as they are migrated', [], [true, false]],
      ['once the older one is gone', [withoutOlder], [true, true]],
      ['when the older one covers some rows only', [withoutOlder, older('', `WHERE name LIKE 'probe%'`)], [true, false]],
      ['when the older one is there and not valid', [withoutOlder, probes('default', 'other'), older('CONCURRENTLY')], [true, false]],
      ['when the one for each organization is missing', [withoutOlder, withoutNew], [false, true]],
      ['when the one for each organization covers some rows only', [withoutOlder, withoutNew, perOrganization('', 'org_id, name', 'WHERE description IS NULL')], [false, true]],
      ['when the one for each organization is not valid', [withoutOlder, withoutNew, probes('other', 'other'), perOrganization('CONCURRENTLY')], [false, true]],
      ['when the one for each organization has its columns the other way round', [withoutOlder, withoutNew, perOrganization('', 'name, org_id')], [true, true]],
    ])('reports on the two name indexes %s', async (_when, change, [uniquePerOrganization, olderIndexRemoved]) => {
      const left = change.some(statement => statement.includes('CONCURRENTLY'))
      const notValid = async () =>
        expect(await q(`SELECT count(*)::int AS n FROM pg_index WHERE indrelid = 'platform_member_groups'::regclass AND NOT indisvalid`)).toEqual([{ n: left ? 1 : 0 }])
      expect(await namesWhile(change, notValid)).toEqual({ uniquePerOrganization, olderIndexRemoved, met: uniquePerOrganization && olderIndexRemoved })
    })

    it('answers a name another organization uses like a free one, and one of its own as taken, once the older index is gone', async () => {
      const create = (actor: string, name: string) => post(actor, '/member-groups', { name })
      const names = await namesWhile([withoutOlder], async () => {
        await create('owner', 'probe of a').expect(200)
        const [free, foreign] = [await create('admin-b', 'probe of b'), await create('admin-b', 'probe of a')]
        expect([free.status, foreign.status], foreign.text).toEqual([200, 200])
        const plain = ({ body }: { body: { data: { item: Record<string, unknown> } } }, name: string) =>
          JSON.stringify(body).replaceAll(String(body.data.item.id), '<id>').replaceAll(name, '<name>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
        expect(plain(foreign, 'probe of a')).toBe(plain(free, 'probe of b'))
        for (const [actor, name] of [['owner', 'probe of a'], ['admin-b', 'probe of a']] as const) {
          const again = await create(actor, name)
          expect([again.status, again.body.error?.code]).toEqual([409, 'PLATFORM_MEMBER_GROUP_NAME_CONFLICT'])
        }
        expect(await q(`SELECT org_id FROM platform_member_groups WHERE name = 'probe of a' ORDER BY org_id`)).toEqual([{ org_id: 'default' }, { org_id: 'other' }])
      })
      expect(names.met).toBe(true)
      // What the report is for: with the older index there, the same request says that another organization has the name.
      try {
        await create('owner', 'probe of a').expect(200)
        expect((await create('admin-b', 'probe of a')).status).toBe(409)
      } finally {
        await q(`DELETE FROM platform_member_groups WHERE name LIKE 'probe%'`)
      }
    })

    it('blocks the switch for unknown, unsettled and stale ownership, then applies a corrected verdict', async () => {
      await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
        VALUES ('platform_member_groups', $1, 'other', 'member_home', 'child', 'test')`, [local])
      await expect(db.transaction().execute(trx => groups.down(trx))).rejects.toMatchObject({ code: '55000' })
      await rule('registry', 'closed')
      await rule('single_home', 'enforcing')
      await rule('directory_sources', 'enforcing')
      await expect(enforce()).rejects.toMatchObject({ constraint: 'oir_isolation_unattributed' })
      await q(`UPDATE platform_member_groups SET org_id = 'other' WHERE name = 'shadow'`)
      await expect(enforce()).rejects.toMatchObject({ constraint: 'oir_isolation_evidence_unresolved' })
      await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
        VALUES ('platform_member_groups', $1, 'default', 'owner', 'disposition', 'test')`, [local])
      await q(`UPDATE platform_member_groups SET org_id = 'other' WHERE id = $1`, [local])
      await expect(enforce()).rejects.toMatchObject({ constraint: 'oir_isolation_evidence_drift' })
      await q(groups.APPLY_MEMBER_GROUP_VERDICTS)
      await q(groups.APPLY_MEMBER_GROUP_VERDICTS)
      expect(await q('SELECT org_id FROM platform_member_groups WHERE id = $1', [local])).toEqual([{ org_id: 'default' }])
      await enforce()
    })

    it('refuses missing, unregistered or changed organizations and rollback after the latch', async () => {
      await expect(q(`INSERT INTO platform_member_groups (name) VALUES ('absent')`)).rejects.toMatchObject({ constraint: 'org_id_required' })
      await expect(q(`UPDATE platform_member_groups SET org_id = 'other' WHERE id = $1`, [local]))
        .rejects.toMatchObject({ constraint: 'org_id_immutable' })
      await expect(q(`INSERT INTO platform_member_groups (name, org_id) VALUES ('unknown', 'unknown')`))
        .rejects.toMatchObject({ constraint: 'org_not_registered' })
      await expect(db.transaction().execute(trx => groups.down(trx))).rejects.toMatchObject({ code: '55000' })
    })

    it('only lists and reads local groups, even for a platform admin sending a different organization', async () => {
      const list = await get('owner', '/member-groups?orgId=other').set('X-Tenant-Id', 'other').expect(200)
      expect(list.body.data.items.map((item: { id: string }) => item.id)).toEqual([local])
      await get('owner', '/member-groups/' + local).expect(200)
      const missing = await get('owner', '/member-groups/' + randomUUID()).expect(404)
      expect((await get('owner', '/member-groups/' + foreign).expect(404)).body).toEqual(missing.body)
      await get('admin-b', '/member-groups/' + foreign).expect(200)
      await get('admin-b', '/member-groups/' + local).expect(404)
      await get('member-b', '/member-groups/' + local).expect(403)
      const absent = await get('no-org', '/member-groups').set('X-Tenant-Id', 'default').expect(403)
      expect(absent.body.error.code).toBe('SESSION_ORG_REQUIRED')
    })

    it('hands out groups, their members and templates a page at a time, and says when there is more', async () => {
      const names = async (path: string, key: string) => {
        const { body } = await get('owner', path).expect(200)
        const data = path.includes(local) ? body.data.item : body.data
        return [data[key].length, data[key === 'members' ? 'membersHasMore' : 'hasMore']]
      }
      await q(`INSERT INTO platform_member_groups (name, org_id) SELECT 'paged-' || lpad(n::text, 3, '0'), 'default' FROM generate_series(1, 201) n`)
      await q(`INSERT INTO delegated_role_scope_templates (name, created_by) SELECT 'paged-' || n, 'owner' FROM generate_series(1, 201) n`)
      await q('INSERT INTO platform_member_group_members (group_id, user_id) SELECT $1, id FROM users WHERE id = ANY($2) ON CONFLICT DO NOTHING',
        [local, ['member', 'outsider', 'delegate']])
      try {
        for (const path of ['/member-groups?q=paged-', '/scope-templates?q=paged-']) {
          expect(await names(path, 'items')).toEqual([200, true])
          expect(await names(path + '&pageSize=5000', 'items')).toEqual([200, true])
          expect(await names(path + '&page=2', 'items')).toEqual([1, false])
          expect(await names(path + '&page=nonsense&pageSize=-1', 'items')).toEqual([200, true])
        }
        expect(await names(`/member-groups/${local}?pageSize=2`, 'members')).toEqual([2, true])
        expect(await names(`/member-groups/${local}?pageSize=2&page=2`, 'members')).toEqual([1, false])
      } finally {
        await q(`DELETE FROM platform_member_groups WHERE name LIKE 'paged-%'`)
        await q(`DELETE FROM delegated_role_scope_templates WHERE name LIKE 'paged-%'`)
        await q('DELETE FROM platform_member_group_members WHERE group_id = $1', [local])
      }
    })

    it('creates in the session organization and adds only its active members', async () => {
      await post('admin-b', '/member-groups', { name: 'Created', orgId: 'default' }).expect(200)
      expect(await q(`SELECT org_id FROM platform_member_groups WHERE name = 'Created'`)).toEqual([{ org_id: 'other' }])
      await post('no-org', '/member-groups', { name: 'Nowhere', orgId: 'default' }).expect(403)
      for (const user of ['member-b', 'inactive']) {
        await post('owner', '/users/' + user + '/member-groups/assign', { groupId: local }).expect(404)
      }
      await post('owner', '/users/member/member-groups/assign', { groupId: foreign }).expect(404)
      await post('owner', '/users/member/member-groups/assign', { groupId: local }).expect(200)
      await post('admin-b', '/users/member/member-groups/unassign', { groupId: local }).expect(404)
      expect(await q('SELECT user_id FROM platform_member_group_members WHERE group_id = $1', [local])).toEqual([{ user_id: 'member' }])
      await post('owner', '/users/member/member-groups/unassign', { groupId: local }).expect(200)
      expect(await q('SELECT user_id FROM platform_member_group_members WHERE group_id = $1', [local])).toEqual([])
    })

    it('does not attach foreign groups to a delegation or template, or apply another organization’s template', async () => {
      const template = (await post('owner', '/scope-templates', { name: 'Delegated' }).expect(200)).body.data.item.id
      const path = '/scope-templates/' + template
      await post('owner', path + '/member-groups/assign', { groupId: foreign }).expect(404)
      await post('owner', path + '/member-groups/assign', { groupId: local }).expect(200)
      await get('admin-b', path).expect(404)
      await post('admin-b', path + '/member-groups/assign', { groupId: foreign }).expect(404)
      await post('owner', '/users/delegate/scope-groups/assign', { groupId: foreign, namespace }).expect(404)
      await post('owner', '/users/delegate/scope-templates/apply', { templateId: template, namespace }).expect(200)
      await post('owner', '/users/delegate/scope-groups/unassign', { groupId: local, namespace }).expect(200)
      await post('owner', '/users/delegate/scope-groups/assign', { groupId: local, namespace }).expect(200)
    })

    it('a template without groups and departments belongs to the organization of its creator', async () => {
      const template: string = (await post('owner', '/scope-templates', { name: 'Empty' }).expect(200)).body.data.item.id
      const path = '/scope-templates/' + template
      const listed = async (actor: string) => (await get(actor, '/scope-templates').expect(200)).text.includes(template)
      const missing = await get('admin-b', '/scope-templates/' + randomUUID()).expect(404)
      expect((await get('admin-b', path).expect(404)).body).toEqual(missing.body)
      expect([await listed('owner'), await listed('admin-b')]).toEqual([true, false])
      await post('admin-b', path + '/member-groups/assign', { groupId: foreign }).expect(404)
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ('member-b', 'stock-prep_admin')`)
      await post('admin-b', '/users/member-b/scope-templates/apply', { templateId: template, namespace }).expect(404)
      await q(`DELETE FROM user_roles WHERE user_id = 'member-b' AND role_id = 'stock-prep_admin'`)
      expect(await q('SELECT group_id FROM delegated_role_scope_template_member_groups WHERE template_id = $1', [template])).toEqual([])
      // Its own organization can fill it. From then on its groups decide, also when the account of the creator is gone.
      await post('owner', path + '/member-groups/assign', { groupId: local }).expect(200)
      await q('UPDATE delegated_role_scope_templates SET created_by = NULL WHERE id = $1', [template])
      await get('owner', path).expect(200)
      await get('admin-b', path).expect(404)
      await post('owner', path + '/member-groups/unassign', { groupId: local }).expect(200)
      for (const actor of ['owner', 'admin-b']) await get(actor, path).expect(404)
    })

    it('ignores stale foreign scopes and foreign members in delegated lists, access, operations and writes', async () => {
      await q(`INSERT INTO delegated_role_admin_member_groups (admin_user_id, namespace, group_id)
        VALUES ('delegate', 'stock-prep', $1), ('delegate', 'stock-prep', $2) ON CONFLICT DO NOTHING`, [local, foreign])
      await q(`INSERT INTO platform_member_group_members (group_id, user_id)
        VALUES ($1, 'member'), ($1, 'member-b'), ($2, 'member'), ($2, 'outsider') ON CONFLICT DO NOTHING`, [local, foreign])
      const access = await get('owner', '/users/member/access').expect(200)
      expect(access.body.data.memberGroups).toMatchObject([{ id: local }])
      const scopes = await get('owner', '/users/delegate/scopes').expect(200)
      expect(scopes.body.data.groupAssignments).toMatchObject([{ groupId: local }])
      const detail = await get('owner', '/member-groups/' + local).expect(200)
      expect(detail.body.data.item.memberCount).toBe(1)
      expect(detail.text).not.toContain('member-b')
      const summary = await get('delegate', '/summary').expect(200)
      expect(summary.text).not.toContain(foreign)
      const list = await get('delegate', '/users').expect(200)
      const searched = await get('delegate', '/users?q=member').expect(200)
      expect(searched.body.data.total).toBe(1)
      expect(list.text).toContain('member@example.test')
      const admission = (user: string, actor = 'delegate') => request(server.url()).patch(root + '/users/' + user + '/namespaces/stock-prep/admission')
        .auth(tokens.get(actor)!, { type: 'bearer' }).send({ enabled: true })
      const operation = '/api/admin/authorization-operations'
      const auth = tokens.get('delegate')!
      const change = (targetUserId: string) => ({ targetUserId, action: { kind: 'admission.set' }, admissionChanges: [{ namespace, enabled: true }] })
      const preview = (target: string) => request(server.url()).post(operation + '/preview')
        .auth(auth, { type: 'bearer' }).send(change(target))
      // To the delegate and to a platform admin somebody of another organization is nobody.
      const answers = async (actor: string, user: string) => {
        const access = await get(actor, '/users/' + user + '/access')
        const role = await post(actor, '/users/' + user + '/roles/assign', { roleId: 'stock-prep_puller' })
        const admitted = await admission(user, actor)
        return [access, role, admitted].map(({ status, body }) => ({ status, code: body.error?.code, message: body.error?.message }))
      }
      const nobody = { status: 404, code: 'NOT_FOUND', message: 'User not found' }
      for (const user of ['nobody', 'member-b']) {
        for (const actor of ['delegate', 'owner']) expect([user, actor, await answers(actor, user)]).toEqual([user, actor, [nobody, nobody, nobody]])
      }
      // Somebody of the organization, reached only through the foreign group, is there and out of scope.
      expect((await answers('delegate', 'outsider')).map(({ status, code }) => [status, code]))
        .toEqual(Array(3).fill([403, 'ROLE_DELEGATION_USER_OUT_OF_SCOPE']))
      for (const user of ['nobody', 'member-b', 'outsider']) {
        expect(list.text).not.toContain(user + '@example.test')
      }
      // An operation names the person in its body: somebody of another organization is a wrong reference, like nobody.
      const wrong = [await preview('nobody').expect(422), await preview('member-b').expect(422)]
      expect(wrong[1].text).toBe(wrong[0].text)
      expect(wrong[0].text).toContain('PRINCIPAL_NOT_IN_ORG')
      await preview('outsider').expect(403)
      await get('delegate', '/users/member/access').expect(200)
      const { body: { expectedVersion } } = await preview('member').expect(200)
      const clientOperationId = randomUUID()
      await request(server.url()).post(operation).auth(auth, { type: 'bearer' })
        .send({ ...change('member'), expectedVersion, clientOperationId }).expect(200)
      const lookup = () => request(server.url()).get(operation + '/' + clientOperationId).auth(auth, { type: 'bearer' })
      await lookup().expect(200)
      await admission('member').expect(200)
      await q(`DELETE FROM delegated_role_admin_member_groups WHERE admin_user_id = 'delegate' AND group_id = $1`, [local])
      await lookup().expect(403)
      await post('owner', '/users/member-b/member-groups/unassign', { groupId: local }).expect(404)
      await post('owner', '/users/member-b/scope-groups/unassign', { groupId: local, namespace }).expect(404)
    })

    it('names every scope that goes with a revoked role, also one that was kept from another organization', async () => {
      await q(`INSERT INTO users (id, email, password_hash, role, is_active, activation_status)
        VALUES ('resigning', 'resigning@example.test', 'x', 'user', true, 'activated')`)
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('resigning', 'default', true)`)
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ('resigning', 'stock-prep_admin')`)
      const held = await q(`INSERT INTO delegated_role_admin_member_groups (admin_user_id, namespace, group_id)
        VALUES ('resigning', $3, $1), ('resigning', $3, $2) RETURNING id::text`, [local, foreign, namespace])
      const operation = (path: string, more: Record<string, unknown>) => request(server.url())
        .post('/api/admin/authorization-operations' + path).auth(tokens.get('owner')!, { type: 'bearer' })
        .send({ targetUserId: 'resigning', action: { kind: 'role.revoke', roleId: 'stock-prep_admin' }, admissionChanges: [], ...more })
      const { body: { expectedVersion } } = await operation('/preview', {}).expect(200)
      const { body: { receipt } } = await operation('', { expectedVersion, clientOperationId: randomUUID() }).expect(200)
      expect(await q(`SELECT 1 FROM delegated_role_admin_member_groups WHERE admin_user_id = 'resigning'`)).toEqual([])
      const named = (receipt.impact.scopeCleanup as Array<{ id: string }>).map(({ id }) => id)
      expect(named.sort()).toEqual(held.map(({ id }) => String(id)).sort())
    })

    it('decides again under its locks: an ended membership and a template that became foreign are refused', async () => {
      await q(`INSERT INTO users (id, email, password_hash, role, is_active, activation_status)
        VALUES ('leaving', 'leaving@example.test', 'x', 'user', true, 'activated')`)
      await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('leaving', 'default', true)`)
      await q(`INSERT INTO user_roles (user_id, role_id) VALUES ('leaving', 'stock-prep_admin')`)
      const template: string = (await post('owner', '/scope-templates', { name: 'Overtaken' }).expect(200)).body.data.item.id
      const groupsOfTemplate = `/scope-templates/${template}/member-groups/`
      await post('owner', groupsOfTemplate + 'assign', { groupId: local }).expect(200)
      /** The request has read the state before `change` and waits for `row`; the change is committed before it goes on. */
      const overtaken = async (row: string, id: string, change: string, path: string, body: Record<string, unknown>) => {
        const session = await pool.connect()
        try {
          await session.query('BEGIN')
          await session.query(change)
          await session.query(`SELECT 1 FROM ${row} WHERE id = $1 FOR UPDATE`, [id])
          const reply = post('owner', path, body).then(result => result.status)
          await vi.waitFor(async () => {
            expect(await q(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).toHaveLength(1)
          }, { timeout: 10_000 })
          await session.query('COMMIT')
          return await reply
        } finally {
          session.release()
        }
      }
      const apply = ['/users/leaving/scope-templates/apply', { templateId: template, namespace }] as const
      for (const [path, body] of [
        ['/users/leaving/member-groups/assign', { groupId: local }],
        ['/users/leaving/scope-groups/assign', { groupId: local, namespace }],
        apply,
      ] as const) {
        expect([path, await overtaken('users', 'leaving', `UPDATE user_orgs SET is_active = false WHERE user_id = 'leaving'`, path, body)])
          .toEqual([path, 404])
        await q(`UPDATE user_orgs SET is_active = true WHERE user_id = 'leaving'`)
      }
      for (const [path, body] of [[groupsOfTemplate + 'unassign', { groupId: local }], apply] as const) {
        expect([path, await overtaken('delegated_role_scope_templates', template,
          `INSERT INTO delegated_role_scope_template_member_groups (template_id, group_id) VALUES ('${template}', '${foreign}')`, path, body)])
          .toEqual([path, 404])
        await q('DELETE FROM delegated_role_scope_template_member_groups WHERE group_id = $1', [foreign])
      }
      expect(await q(`SELECT group_id FROM platform_member_group_members WHERE user_id = 'leaving'
        UNION ALL SELECT group_id FROM delegated_role_admin_member_groups WHERE admin_user_id = 'leaving'`)).toEqual([])
      expect(await q('SELECT group_id FROM delegated_role_scope_template_member_groups WHERE template_id = $1', [template]))
        .toEqual([{ group_id: local }])
      await post('owner', ...apply).expect(200)
    })

    it('every step asks for the organization itself: the people reached, the rows held, the version and the command', async () => {
      const run = (text: string, params?: unknown[]) => pool.query(text, params)
      const { isUserWithinDelegatedScope } = await import('../../src/admin/authorization-operation-audience')
      const { enumerateScopePathWitness } = await import('../../src/admin/delegated-scope-witness')
      const { readDelegationActivations } = await import('../../src/admin/delegated-scope-activation')
      const { writeDelegatedAdminMemberGroupsCommand } = await import('../../src/admin/delegated-scope-commands')
      await q(`INSERT INTO delegated_role_admin_member_groups (admin_user_id, namespace, group_id)
        SELECT 'delegate', $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`, [namespace, [local, foreign]])
      await q(`INSERT INTO platform_member_group_members (group_id, user_id)
        VALUES ($1, 'member'), ($1, 'member-b'), ($2, 'member'), ($2, 'outsider') ON CONFLICT DO NOTHING`, [local, foreign])
      const reached = async (user: string, org?: string) => [
        await isUserWithinDelegatedScope('delegate', [namespace], user, run, org),
        (await enumerateScopePathWitness(run, 'delegate', [namespace], user, org)).memberships.length,
      ]
      expect(await reached('member', 'default')).toEqual([true, 1])
      for (const user of ['member-b', 'outsider']) expect([user, await reached(user, 'default')]).toEqual([user, [false, 0]])
      expect(await reached('member')).toEqual([false, 0])

      const version = async () => (await readDelegationActivations(run, 'owner', 'delegate', [namespace], 'default'))[0]!.version
      const shown = await version()
      await q('UPDATE delegated_role_admin_member_groups SET updated_at = now() WHERE group_id = $1', [foreign])
      expect(await version()).toBe(shown)

      const assign = (groupId: string, orgId?: string) =>
        writeDelegatedAdminMemberGroupsCommand({ actorId: 'owner', userId: 'delegate', namespace, groupId, action: 'assign', orgId })
      expect(await assign(foreign, 'default')).toMatchObject({ refused: 'missing-group' })
      await expect(assign(local)).rejects.toThrow()
      expect(await assign(local, 'default')).toMatchObject({ refused: false })
    })

    describe('delegation by department', () => {
      const departments = { local: '', beside: '', foreign: '' }
      const run = (text: string, params?: unknown[]) => pool.query(text, params)
      const writes = [
        (user: string) => request(server.url()).patch(`${root}/users/${user}/namespaces/${namespace}/admission`)
          .auth(tokens.get('delegate')!, { type: 'bearer' }).send({ enabled: true }),
        (user: string) => post('delegate', `/users/${user}/roles/assign`, { roleId: 'stock-prep_puller' }),
      ]
      const refusals = async (user: string) => {
        const codes: string[] = []
        for (const write of writes) codes.push((await write(user).expect(403)).body.error.code)
        return [...new Set(codes)]
      }
      const rightsOfMember = () => q(`SELECT role_id AS held FROM user_roles WHERE user_id = 'member'
        UNION ALL SELECT namespace || updated_at FROM user_namespace_admissions WHERE user_id = 'member' ORDER BY 1`)
      const assign = (directoryDepartmentId: string) =>
        post('owner', '/users/delegate/scopes/assign', { namespace, directoryDepartmentId })
      const offered = async (search = '') => (await get('owner', '/departments?q=' + search).expect(200)).body.data.items
        .map((item: { directoryDepartmentId: string }) => item.directoryDepartmentId).sort()

      beforeAll(async () => {
        // Here the delegate has no group of the own organization.
        await q(`DELETE FROM delegated_role_admin_member_groups WHERE admin_user_id = 'delegate' AND group_id = $1`, [local])
        const [connection] = await q(`INSERT INTO directory_integrations (org_id, provider, name, corp_id, status)
          VALUES ('default', 'dingtalk', 'Local directory', 'local', 'active') RETURNING id`)
        const owners = { local: [connection!.id, 'local'], beside: [connection!.id, 'local'], foreign: [integration, 'other'] }
        for (const name of ['local', 'beside', 'foreign'] as const) {
          const [owner, corp] = owners[name]
          const [department] = await q(`INSERT INTO directory_departments (integration_id, external_department_id, name)
            VALUES ($1, $2, $2) RETURNING id`, [owner, 'scope-' + name])
          departments[name] = String(department!.id)
          if (name === 'local') continue
          // The member has an account in both directories, in neither of them in the department called local.
          await q(`WITH account AS (
              INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name)
              VALUES ($1, $2, $3, $3, 'member') RETURNING id
            ), placed AS (
              INSERT INTO directory_account_departments (directory_account_id, directory_department_id) SELECT id, $4 FROM account
            ) INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
            SELECT id, 'member', 'linked', 'manual' FROM account`, [owner, corp, 'scope-' + name, department!.id])
        }
        await q(`INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id)
          VALUES ('delegate', $1, $2)`, [namespace, departments.foreign])
      })

      afterAll(async () => {
        await q(`DELETE FROM directory_accounts WHERE external_key LIKE 'scope-%'`)
        await q('DELETE FROM directory_departments WHERE id = ANY($1::uuid[])', [Object.values(departments)])
        // An organization binds one source for each provider: the cases below connect their own.
        await q(`DELETE FROM directory_integrations WHERE name = 'Local directory'`)
      })

      it('a department of another organization is no scope: it is not shown and reaches nobody', async () => {
        const before = await rightsOfMember()
        for (const reply of [
          await get('delegate', '/summary').expect(200), await get('delegate', '/users').expect(200),
          await get('owner', '/users/delegate/scopes').expect(200),
        ]) {
          expect(reply.body.data.scopeAssignments).toEqual([])
          expect(reply.text).not.toContain('member@example.test')
        }
        expect(await refusals('member')).toEqual(['ROLE_DELEGATION_SCOPE_REQUIRED'])
        const { writeRoleDelegationNamespaceAdmissionCommand } = await import('../../src/admin/role-delegation-namespace-admission-command')
        await expect(writeRoleDelegationNamespaceAdmissionCommand({
          actorId: 'delegate', userId: 'member', namespace, enabled: true, isPlatformAdmin: false, orgId: 'default',
        })).rejects.toMatchObject({ code: 'ROLE_DELEGATION_SCOPE_REQUIRED' })
        expect(await rightsOfMember()).toEqual(before)

        const activation = await import('../../src/admin/delegated-scope-activation')
        expect(await activation.readDelegationActivations(run, 'owner', 'delegate', [namespace], 'default'))
          .toMatchObject([{ enabled: false, hasConfiguredScope: false }])
        await expect(activation.assertConfiguredActiveDelegation(run, 'delegate', namespace, true, 'default'))
          .rejects.toMatchObject({ code: 'ROLE_DELEGATION_ACTIVATION_SCOPE_REQUIRED' })
      })

      it('only a department of the organization is offered and assigned', async () => {
        expect(await offered()).toEqual([departments.local, departments.beside].sort())
        expect(await offered('scope-foreign')).toEqual([])
        expect((await get('no-org', '/departments').expect(403)).body.error.code).toBe('SESSION_ORG_REQUIRED')
        const unknown = await assign(randomUUID()).expect(404)
        expect((await assign(departments.foreign).expect(404)).body).toEqual(unknown.body)
        const given = await assign(departments.local).expect(200)
        expect(given.body.data.scopeAssignments).toMatchObject([{ directoryDepartmentId: departments.local }])
      })

      it('beside a department of the organization it adds nobody and changes no version', async () => {
        const before = await rightsOfMember()
        const listed = await get('delegate', '/users?includeIneligible=true').expect(200)
        expect(listed.body.data).toMatchObject({ total: 0, items: [{ id: 'member', selectable: false }] })
        expect(await refusals('member')).toEqual(['ROLE_DELEGATION_USER_OUT_OF_SCOPE'])
        await request(server.url()).post('/api/admin/authorization-operations/preview').auth(tokens.get('delegate')!, { type: 'bearer' })
          .send({ targetUserId: 'member', action: { kind: 'admission.set' }, admissionChanges: [{ namespace, enabled: true }] }).expect(403)
        expect(await rightsOfMember()).toEqual(before)
        const { enumerateScopePathWitness } = await import('../../src/admin/delegated-scope-witness')
        expect((await enumerateScopePathWitness(run, 'delegate', [namespace], 'member', 'default')).departmentIds).toEqual([])

        const { readDelegationActivations } = await import('../../src/admin/delegated-scope-activation')
        const version = async () => (await readDelegationActivations(run, 'owner', 'delegate', [namespace], 'default'))[0]!.version
        const shown = await version()
        await q('UPDATE delegated_role_admin_scopes SET updated_at = now() WHERE directory_department_id = $1', [departments.foreign])
        expect(await version()).toBe(shown)
      })

      it('a template with a department belongs to the organization of the department', async () => {
        const template: string = (await post('owner', '/scope-templates', { name: 'Department' }).expect(200)).body.data.item.id
        const path = '/scope-templates/' + template
        const unknown = await post('owner', path + '/departments/assign', { directoryDepartmentId: randomUUID() }).expect(404)
        expect((await post('owner', path + '/departments/assign', { directoryDepartmentId: departments.foreign }).expect(404)).body)
          .toEqual(unknown.body)
        await post('owner', path + '/departments/assign', { directoryDepartmentId: departments.local }).expect(200)
        await q('UPDATE delegated_role_scope_templates SET created_by = NULL WHERE id = $1', [template])
        await get('owner', path).expect(200)
        await get('admin-b', path).expect(404)
        // Replacing the scopes of a person replaces those of this organization.
        const scopes = () => q('SELECT directory_department_id AS id FROM delegated_role_admin_scopes WHERE admin_user_id = $1', ['delegate'])
        await assign(departments.beside).expect(200)
        await post('owner', '/users/delegate/scope-templates/apply', { templateId: template, namespace, mode: 'replace' }).expect(200)
        expect((await scopes()).map(row => row.id).sort()).toEqual([departments.local, departments.foreign].sort())
        expect(await q(`SELECT group_id FROM delegated_role_admin_member_groups WHERE admin_user_id = 'delegate'`))
          .toEqual([{ group_id: foreign }])
      })

      it('compatibility mode offers, shows and counts every department', async () => {
        strict.value = false
        try {
          expect(await offered('scope-')).toEqual(Object.values(departments).sort())
          for (const department of [departments.local, departments.foreign]) await assign(department).expect(200)
          const shown = await get('delegate', '/users').expect(200)
          expect(shown.body.data.scopeAssignments).toHaveLength(2)
          expect(shown.text).toContain('member@example.test')
        } finally {
          strict.value = true
        }
      })
    })

    it('a scheduled sync in compatibility mode writes the non-default integration organization', async () => {
      const { syncDirectoryIntegration } = await import('../../src/directory/directory-sync')
      const [connection] = await q(`UPDATE directory_integrations
        SET config = '{"rootDepartmentId":"other-root","memberGroupSyncMode":"sync_scoped_departments","memberGroupDepartmentIds":["other-root"]}'
        WHERE org_id = 'other' AND provider = 'dingtalk' RETURNING id`)
      const id = String(connection!.id)
      strict.value = false
      try {
        await syncDirectoryIntegration(id, 'system:scheduler', 'scheduler')
        expect(await q('SELECT org_id FROM platform_member_groups WHERE description = $1',
          [`dingtalk-sync-group:${id}:other-root`])).toEqual([{ org_id: 'other' }])
      } finally {
        strict.value = true
      }
    })

    it('scheduled sync of default under isolation projects active members and ignores another organization’s matching marker', async () => {
      const { syncDirectoryIntegration } = await import('../../src/directory/directory-sync')
      const [connection] = await q(`INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled, config)
        VALUES ('default', 'dingtalk', 'Scheduled', 'scheduled', 'active', true,
          '{"memberGroupSyncMode":"sync_scoped_departments","memberGroupDepartmentIds":["1","dept"]}') RETURNING id`)
      const id = String(connection!.id)
      const marker = `dingtalk-sync-group:${id}:dept`
      await q(`INSERT INTO platform_member_groups (name, description, org_id) VALUES ('Foreign marker', $1, 'other')`, [marker])
      const [foreign] = await q(`INSERT INTO platform_member_group_members (group_id, user_id)
        SELECT g.id, u.user_id FROM platform_member_groups g JOIN user_orgs u ON u.org_id = g.org_id
        WHERE g.description = $1 AND u.is_active LIMIT 1 RETURNING user_id`, [marker])
      const foreignVersion = () => q('SELECT version FROM subject_authorization_versions WHERE subject_id = $1', [foreign!.user_id])
      const version = await foreignVersion()
      for (const user of ['sync-active', 'sync-inactive']) {
        await q(`INSERT INTO users (id, email, password_hash, role, is_active, activation_status)
          VALUES ($1, $1 || '@example.test', 'x', 'user', $2, 'activated')`, [user, user === 'sync-active'])
        await q(`WITH account AS (
            INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, union_id, external_key, name, is_active, last_seen_at)
            VALUES ($1, 'scheduled', $2, $2, $2, $2, true, now()) RETURNING id
          ) INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
          SELECT id, $2, 'linked', 'manual' FROM account`, [id, user])
      }
      const { run } = await syncDirectoryIntegration(id, 'system:scheduler', 'scheduler')
      expect(run.status).toBe('completed')
      expect(await foreignVersion()).toEqual(version)
      expect(await q(`SELECT g.org_id, m.user_id FROM platform_member_groups g
        LEFT JOIN platform_member_group_members m ON m.group_id = g.id
        WHERE g.description = $1 ORDER BY g.org_id`, [marker])).toEqual([
        { org_id: 'default', user_id: 'sync-active' }, { org_id: 'other', user_id: foreign!.user_id },
      ])
      expect(await q(`SELECT name FROM platform_member_groups WHERE description = $1 AND org_id = 'other'`, [marker]))
        .toEqual([{ name: 'Foreign marker' }])
    })

    it('refuses a group for a closed organization', async () => {
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('closed', 'api', 'test')`)
      await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'closed'`)
      await expect(q(`INSERT INTO platform_member_groups (name, org_id) VALUES ('closed', 'closed')`))
        .rejects.toMatchObject({ constraint: 'org_closed' })
    })
  })
})
