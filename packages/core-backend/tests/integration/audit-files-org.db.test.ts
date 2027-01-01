import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { outdoorPhotoOrgCases } from '../helpers/outdoor-photo-org-cases'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { auditOrgWriters } from '../helpers/audit-org-writers'
import { filesOrgCases } from '../helpers/files-org-cases'
import { functionInsertSites } from '../org-isolation/insert-sites'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))
// The real check, which a case may answer for once.
vi.mock('../../src/org/file-org', async (original) => {
  const actual = await original<typeof import('../../src/org/file-org')>()
  return { ...actual, isFileOfOrg: vi.fn(actual.isFileOfOrg) }
})
vi.mock('../../src/integrations/dingtalk/client', async (original) => {
  const actual = await original<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('test', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const psql = process.env.PSQL || 'psql'
const hasPsql = spawnSync(psql, ['--version']).status === 0

describe.skipIf(!url)('audit and file ownership', () => {
  let fx: MultiOrgFixture
  let storage: string
  const setStrict = (strict: boolean) => { mode.strict = strict }
  beforeEach(() => setStrict(true))
  beforeAll(async () => {
    const tmp = resolve(__dirname, '../../../../tmp')
    await mkdir(tmp, { recursive: true })
    storage = await mkdtemp(resolve(tmp, 'audit-files-'))
    vi.stubEnv('STORAGE_PATH', storage)
    fx = await createMultiOrgFixture(url!)
  }, 600_000)
  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
    if (storage) await rm(storage, { recursive: true, force: true })
  }, 120_000)

  auditOrgWriters(() => fx, setStrict)
  filesOrgCases(() => fx, setStrict)
  outdoorPhotoOrgCases(() => fx, setStrict)

  it('gives a delivery sent again by another organization to the one whose it is', async () => {
    const { HARD_RULE_SPEC, readScanCatalog, runHardRuleCheck } = await import('../../src/org/hard-rule-scanner')
    const query = (text: string, params?: unknown[]) => fx.db.query(text, params)
    const check = HARD_RULE_SPEC.checks.find(entry => entry.id === 'json:operation_audit_logs.meta')!
    const crossings = async () => runHardRuleCheck(query, HARD_RULE_SPEC, await readScanCatalog(query), check)
    const before = await crossings()
    const deliveryId = (await query(`INSERT INTO attendance_notification_deliveries
        (org_id, source_type, source_key, recipient_user_id, recipient_role, channel, status, next_attempt_at)
      VALUES ($1, 'reminder', $2, $3, 'employee', 'dingtalk_work_notification', 'sent', now()) RETURNING id::text`,
    [fx.orgs.a, randomUUID(), fx.users.aMember])).rows[0].id as string
    const unknown = randomUUID()
    for (const [id, status] of [[deliveryId, 200], [unknown, 404]] as const) {
      const reply = await fx.call('bAdmin', 'POST', `/api/attendance-admin/notification-deliveries/${id}/redeliver`)
      expect(reply.status, reply.text).toBe(status)
    }
    const rows = async (id: string) => (await query(
      `SELECT org_id, org_attribution, meta -> 'redelivery' ->> 'org_id' AS of FROM operation_audit_logs WHERE resource_id = $1`, [id])).rows
    await vi.waitFor(async () => { for (const id of [deliveryId, unknown]) expect(await rows(id)).toHaveLength(1) }, { timeout: 5_000 })
    expect.soft(await rows(deliveryId)).toEqual([{ org_id: fx.orgs.a, org_attribution: 'org', of: fx.orgs.a }])
    // Nobody's: the one who asked is all there is to go by.
    expect.soft(await rows(unknown)).toEqual([{ org_id: fx.orgs.b, org_attribution: 'org', of: null }])
    const seen = async (actor: 'aMember' | 'bMember' | 'bAdmin') => {
      const reply = await fx.call(actor, 'GET', `/api/audit-logs?resourceId=${deliveryId}`)
      expect(reply.status, reply.text).toBe(200)
      return reply.data.data.items.length
    }
    expect([await seen('aMember'), await seen('bMember'), await seen('bAdmin')]).toEqual([1, 0, 0])
    expect(before).toMatchObject({ state: 'ran' })
    expect(await crossings()).toEqual(before)
  })

  it('shows the grants and reveals of a base to its organization without those of any other time', async () => {
    const baseId = fx.objects.b.ids.base!
    const marker = `history-${randomUUID()}`
    for (const [suffix, org, attribution] of [['own', fx.orgs.b, 'org'], ['elsewhere', fx.orgs.a, 'org'], ['unsaid', null, 'legacy'], ['platform', null, 'platform']] as const) {
      await fx.db.query(`INSERT INTO operation_audit_logs (actor_id, actor_type, action, resource_type, resource_id, metadata, meta, org_id, org_attribution)
        VALUES ($1, 'user', 'history_field_audit_grant.issue', 'meta_history_audit_grant', $2, $3::jsonb, $3::jsonb, $4, $5)`,
      [fx.users.aAdmin, randomUUID(), JSON.stringify({ baseId, reason: `${marker}-${suffix}` }), org, attribution])
    }
    const reasons = async (actor: 'bMember' | 'bAdmin') => {
      const reply = await fx.call(actor, 'GET', `/api/multitable/bases/${baseId}/history-audit-log?kind=grant&limit=200`)
      expect(reply.status, reply.text).toBe(200)
      return (reply.data.data.entries as Array<{ reason: string | null }>).map(entry => entry.reason).filter(reason => reason?.startsWith(marker))
        .map(reason => reason!.slice(marker.length + 1)).sort()
    }
    for (const actor of ['bMember', 'bAdmin'] as const) expect.soft(await reasons(actor)).toEqual(['own'])
    setStrict(false)
    expect(await reasons('bMember')).toEqual(['elsewhere', 'own', 'platform', 'unsaid'])
  })

  it('filters audit pages, counts and exports by the verified organization and explicit platform scope', async () => {
    const marker = 'audit-visibility-'
    for (const [suffix, attribution, org] of [
      ['a', 'org', fx.orgs.a], ['b', 'org', fx.orgs.b], ['platform', 'platform', null], ['legacy', 'legacy', null],
    ] as const) {
      const values = [marker + suffix, attribution, org]
      await fx.db.query(`INSERT INTO operation_audit_logs (action, resource_id, org_attribution, org_id)
        VALUES ('visibility', $1, $2, $3)`, values)
      await fx.db.query(`INSERT INTO audit_logs
        (action, event_type, event_category, resource_type, resource_id, org_attribution, org_id)
        VALUES ('visibility', 'UPDATE', 'SYSTEM', 'user', $1, $2, $3)`, values)
    }
    const operation = randomUUID()
    await fx.db.query(`INSERT INTO authorization_operation_receipts
      (actor_id, client_operation_id, request_digest, expected_version, target_user_id, action, receipt)
      VALUES ($1, $2, 'test', 'test', $3, '{"action":{"kind":"role.assign"}}', '{}')`,
    [fx.users.aAdmin, operation, marker + 'authorization'])
    await fx.db.query(`INSERT INTO authorization_operation_audit (actor_id, client_operation_id, reason_origin, impact)
      VALUES ($1, $2, 'not_required', '{}')`, [fx.users.aAdmin, operation])

    const operations = '/api/audit-logs?action=visibility'
    const admin = '/api/admin/audit-activity'
    for (const actor of ['bMember', 'bAdmin'] as const) {
      for (const filter of ['', 'platform', 'legacy'] as const) {
        const suffix = filter ? '&orgAttribution=' + filter : ''
        const expected = [marker + (filter || 'b')]
        const headers = { 'x-tenant-id': fx.orgs.a }
        const get = (route: string) => fx.call(actor, 'GET', route + suffix, { headers })
        const page = await get(operations)
        const csv = await get(operations + '&format=csv')
        const ndjson = await get(operations + '&format=ndjson')
        if (actor === 'bMember' && filter) {
          expect.soft([page.status, csv.status, ndjson.status]).toEqual([403, 403, 403])
          continue
        }
        const ids = (text: string) => (text.match(/audit-visibility-[a-z]+/g) ?? []).sort()
        expect.soft(page.data?.data?.total).toBe(1)
        for (const response of [page, csv, ndjson]) {
          expect.soft(response.status).toBe(200)
          expect.soft(ids(response.text)).toEqual(expected)
        }
        if (actor !== 'bAdmin') continue
        const list = await get(admin + '?q=' + marker)
        const exported = await get(admin + '/export.csv?q=' + marker)
        if (filter === 'platform') expected.unshift(marker + 'authorization')
        expect.soft(list.data?.data?.total).toBe(expected.length)
        expect.soft(ids(list.text)).toEqual(expected)
        expect.soft(ids(exported.text)).toEqual(expected)
      }
    }
    for (const actor of ['noOrg', 'suspended'] as const) {
      expect((await fx.call(actor, 'GET', operations)).status).toBe(403)
    }
    setStrict(false)
    expect((await fx.call('bMember', 'GET', operations + '&orgAttribution=platform')).data.data.total).toBe(4)
    expect((await fx.call('bAdmin', 'GET', admin + '?q=' + marker)).data.data.total).toBe(5)
  })

  it('rejects invalid audit shapes on both live tables and in the archive', async () => {
    for (const [attribution, org] of [['org', null], ['org', '  '], ['platform', fx.orgs.a], ['other', null]]) {
      await expect(fx.db.query('INSERT INTO operation_audit_logs (action, org_attribution, org_id) VALUES (\'test\', $1, $2)',
        [attribution, org])).rejects.toMatchObject({ code: '23514' })
      await expect(fx.db.query(`INSERT INTO audit_logs (event_type, event_category, action, org_attribution, org_id)
        VALUES ('UPDATE', 'SYSTEM', 'test', $1, $2)`, [attribution, org])).rejects.toMatchObject({ code: '23514' })
    }
    // The archive takes whole rows of the live table.
    const archive = (attribution: string | null, org: string | null) => fx.db.query(`INSERT INTO audit_logs_archive
      SELECT (jsonb_populate_record(NULL::audit_logs_archive, to_jsonb(a) || jsonb_build_object('org_attribution', $1::text, 'org_id', $2::text))).*
        FROM audit_logs a ORDER BY a.id LIMIT 1 RETURNING id`, [attribution, org])
    for (const [attribution, org] of [['org', null], ['org', '  '], ['platform', fx.orgs.a], ['other', null]] as const) {
      await expect(archive(attribution, org)).rejects.toMatchObject({ code: '23514' })
    }
    const { rows } = await archive('platform', null)
    expect(rows).toHaveLength(1)
    await fx.db.query('DELETE FROM audit_logs_archive WHERE id = $1', [rows[0].id])
  })

  it('has no database function that writes an audit row of its own', async () => {
    const { rows } = await fx.db.query(`SELECT n.nspname || '.' || p.proname AS name, p.prosrc AS body
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')`)
    const tables = new Set(['audit_logs', 'operation_audit_logs', 'audit_logs_archive'])
    expect(functionInsertSites([{ name: 'public.probe', body: "BEGIN INSERT INTO audit_logs (action) VALUES ('x'); END" }], tables))
      .toEqual([expect.stringMatching(/^public\.probe \| audit_logs \| /)])
    const live = functionInsertSites(rows, tables).filter(site => !site.includes(' | ? | '))
    // The archive takes whole rows, their organization included.
    expect(live).toEqual([expect.stringMatching(/^public\.archive_old_audit_logs \| audit_logs_archive \| /)])
  })

  it('keeps old inserts readable only through the explicit legacy filter', async () => {
    const action = 'old-insert'
    await fx.db.query(`INSERT INTO audit_logs (event_type, event_category, resource_type, action)
      VALUES ('UPDATE', 'SYSTEM', 'user', $1)`, [action])
    await fx.db.query('INSERT INTO operation_audit_logs (action, org_id) VALUES ($1, $2)', [action, fx.orgs.b])
    for (const path of ['/api/audit-logs', '/api/admin/audit-activity']) {
      const route = path + '?action=' + action
      const page = await fx.call('bAdmin', 'GET', route)
      expect(page.status).toBe(200)
      expect.soft(page.data.data.total, route).toBe(0)
      const legacy = await fx.call('bAdmin', 'GET', route + '&orgAttribution=legacy')
      expect.soft(legacy.data.data.total, route).toBe(1)
    }
  })

  it('announces strict mode to the audit page only while enabled', async () => {
    const get = () => fx.call('bAdmin', 'GET', '/api/admin/access-capabilities')
    expect((await get()).data.data.multiOrgStrict).toBe(true)
    setStrict(false)
    expect((await get()).data.data).not.toHaveProperty('multiOrgStrict')
  })

  it('keeps whose an audit event was across down and up, and labels what an older image writes legacy', async () => {
    const { rows } = await fx.db.query(`SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'org_attribution'
        AND table_name IN ('audit_logs','audit_logs_archive','operation_audit_logs')`)
    expect(rows).toHaveLength(3)
    const migration = await import('../../src/db/migrations/zzzz20261229235000_audit_files_org')
    const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: fx.db }) })
    const rollback = new Error('roll back schema test')
    await expect(db.transaction().execute(async trx => {
      const refused = async (message: string, prepare: string[] = []) => {
        await sql`SAVEPOINT refused`.execute(trx)
        for (const statement of prepare) await sql.raw(statement).execute(trx)
        await expect(migration.down(trx)).rejects.toThrow(message)
        await sql`ROLLBACK TO SAVEPOINT refused`.execute(trx)
      }
      await refused('isolation has left shadow', [
        'ALTER TABLE org_isolation_rules DISABLE TRIGGER USER',
        "UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'isolation'",
      ])
      // Ownership somebody decided, or that nothing left behind would give again, is not thrown away.
      await refused('file ownership has been decided')
      await sql`DELETE FROM org_backfill_evidence WHERE table_name = 'files' AND level = 'disposition'`.execute(trx)
      await refused('file ownership cannot be derived again')
      await refused('file ownership cannot be derived again', [
        'UPDATE files SET org_id = NULL',
        `INSERT INTO users (id, email, password_hash, role, is_active, activation_status)
          VALUES ('mover', 'mover@example.test', 'x', 'user', true, 'activated')`,
        `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('mover', '${fx.orgs.a}', false), ('mover', '${fx.orgs.b}', true)`,
        `INSERT INTO files (id, owner_id, org_id) VALUES ('${randomUUID()}', 'mover', '${fx.orgs.b}')`,
      ])
      // While there is only one organization, no uploader is needed to know whose a file is.
      await sql`SAVEPOINT single`.execute(trx)
      await sql`CREATE TEMP TABLE orgs ON COMMIT DROP AS SELECT * FROM public.orgs WHERE org_id = 'default'`.execute(trx)
      await sql`UPDATE files SET org_id = 'default'`.execute(trx)
      await migration.down(trx)
      await sql`ROLLBACK TO SAVEPOINT single`.execute(trx)
      await sql`UPDATE files SET org_id = NULL`.execute(trx)
      await sql`INSERT INTO files (id, owner_id, org_id) VALUES (${randomUUID()}, ${fx.users.aMember}, ${fx.orgs.a})`.execute(trx)
      await sql`INSERT INTO operation_audit_logs (action, org_id, org_attribution) VALUES ('pre-up', ${fx.orgs.b}, 'org')`.execute(trx)
      await sql`INSERT INTO audit_logs (event_type, event_category, action, org_attribution) VALUES ('UPDATE', 'SYSTEM', 'pre-up', 'platform')`.execute(trx)
      await migration.down(trx)
      await sql`INSERT INTO operation_audit_logs (action) VALUES ('pre-up')`.execute(trx)
      await sql`INSERT INTO audit_logs (event_type, event_category, action) VALUES ('UPDATE', 'SYSTEM', 'pre-up')`.execute(trx)
      await sql`INSERT INTO files (id) VALUES (${randomUUID()})`.execute(trx)
      const columns = await sql`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public'
        AND table_name IN ('audit_logs','audit_logs_archive','operation_audit_logs','files')
        AND column_name IN ('org_id','org_attribution') ORDER BY table_name`.execute(trx)
      expect(columns.rows.map(row => (row as { table_name: string }).table_name))
        .toEqual(['audit_logs', 'audit_logs', 'audit_logs_archive', 'audit_logs_archive', 'operation_audit_logs', 'operation_audit_logs'])
      await migration.up(trx)
      const scoped = await sql`SELECT table_name, checked, unattributed > 0 AS missing FROM mo.mo_scoped_table_blockers()
        WHERE table_name IN ('audit_logs', 'operation_audit_logs', 'files')`.execute(trx)
      expect(scoped.rows).toEqual([{ table_name: 'files', checked: true, missing: true }])
      const previous = await sql`SELECT org_id, org_attribution FROM operation_audit_logs WHERE action = 'pre-up'
        UNION ALL SELECT org_id, org_attribution FROM audit_logs WHERE action = 'pre-up' ORDER BY 2, 1`.execute(trx)
      expect(previous.rows).toEqual([
        { org_id: null, org_attribution: 'legacy' }, { org_id: null, org_attribution: 'legacy' },
        { org_id: fx.orgs.b, org_attribution: 'org' }, { org_id: null, org_attribution: 'platform' },
      ])
      await sql`INSERT INTO audit_logs_archive SELECT * FROM audit_logs WHERE action = 'pre-up'`.execute(trx)
      throw rollback
    })).rejects.toBe(rollback)
  })

  it.runIf(hasPsql || process.env.EXPECT_DB === '1')('builds every index again that an interrupted run left unusable, beside an open transaction', async () => {
    const script = resolve(__dirname, '../../scripts/org-isolation/audit-files-indexes.sql')
    const run = () => new Promise<{ code: number | null; output: string }>((done, fail) => {
      const child = spawn(psql, ['-X', '-q', '-d', process.env.DATABASE_URL!, '-f', script])
      let output = ''
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
      child.on('error', fail).on('close', code => done({ code, output }))
    })
    const indexes = async () => (await fx.db.query(`SELECT c.oid, c.relname AS name, x.indisvalid AS valid
      FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
      WHERE c.relname = t.relname || '_org_time_idx' ORDER BY c.relname`)).rows as Array<{ oid: number; name: string; valid: boolean }>
    const partitions = (await fx.db.query(`SELECT c.relname AS name FROM pg_partition_tree('audit_logs') p
      JOIN pg_class c ON c.oid = p.relid WHERE p.isleaf`)).rows.map(row => row.name as string)
    const holder = await fx.db.connect()
    const builder = await fx.db.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(`LOCK TABLE operation_audit_logs, ${partitions[0]} IN ROW EXCLUSIVE MODE`)
      await builder.query("SET lock_timeout = '100ms'")
      for (const [table, time] of [['operation_audit_logs', 'occurred_at'], [partitions[0], 'created_at']]) {
        await expect(builder.query(`CREATE INDEX CONCURRENTLY ${table}_org_time_idx ON ${table} (org_attribution, org_id, ${time} DESC)`))
          .rejects.toMatchObject({ code: '55P03' })
      }
      expect((await indexes()).map(index => index.valid)).toEqual([false, false])
      const started = run()
      // Longer than the script waits for a lock that holds up others.
      await new Promise(resume => { setTimeout(resume, 6000) })
      await holder.query('COMMIT')
      const ended = await started
      expect(ended.code, ended.output).toBe(0)
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
      await builder.query('RESET lock_timeout')
      builder.release()
    }
    const built = await indexes()
    expect(built.map(index => index.name)).toEqual(expect.arrayContaining(
      ['audit_logs', 'files', 'operation_audit_logs', partitions[0]].map(table => table + '_org_time_idx')))
    expect(built.filter(index => !index.valid)).toEqual([])
    expect((await run()).code).toBe(0)
    expect(await indexes()).toEqual(built)
  }, 60_000)

  it('previews the file fill from the command line and says why it did not run', () => {
    const run = (args: string[], env: NodeJS.ProcessEnv = {}) => {
      const { status, stdout, stderr } = spawnSync('pnpm', ['exec', 'tsx', 'scripts/backfill-file-orgs.ts', ...args],
        { cwd: resolve(__dirname, '../..'), env: { ...process.env, ...env }, encoding: 'utf8' })
      return { status, output: stdout + stderr }
    }
    expect(run([])).toEqual({ status: 0, output: expect.stringMatching(/dryRun: true.*updated: 0/) })
    expect(run(['--aply'])).toEqual({ status: 1, output: expect.stringContaining('Expected --dry-run or --apply') })
    const unreachable = run([], { DATABASE_URL: 'postgres://somebody@127.0.0.1:1/somewhere' })
    expect(unreachable).toEqual({ status: 1, output: expect.stringContaining('ECONNREFUSED') })
    expect(unreachable.output).not.toContain('127.0.0.1')
  }, 60_000)

  // The last one: a closed registry stays closed.
  it('records the platform for a new organization and for the switches that hold for all of them', async () => {
    const { CLOSE_REGISTRY_CONFIRMATION, CREATE_ORGANIZATION_CONFIRMATION } = await import('../../src/org/org-registry')
    for (const name of ['MULTI_ORG_ENABLED', 'MULTI_ORG_DIRECTORY_SOURCES_ENABLED']) vi.stubEnv(name, 'true')
    /** A rule is on, as if the database had been ready for it. */
    const enforced = async (...rules: string[]) => {
      await fx.db.query('ALTER TABLE org_isolation_rules DISABLE TRIGGER USER')
      await fx.db.query("UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = ANY($1)", [rules])
      await fx.db.query('ALTER TABLE org_isolation_rules ENABLE TRIGGER USER')
    }
    await enforced('single_home', 'directory_sources')
    const orgId = 'made-' + randomUUID().slice(0, 8)
    for (const [route, body, type, action, resource] of [
      ['/orgs/rules/single-home', { mode: 'shadow' }, 'single-home-enforcement', 'switch', 'single_home'],
      ['/directory/sources/enforcement', { mode: 'shadow' }, 'directory-sources-enforcement', 'switch', 'directory_sources'],
      ['/orgs/registry/close', { confirmation: CLOSE_REGISTRY_CONFIRMATION }, 'organization-registry', 'close', 'registry'],
      ['/orgs', { orgId, confirmOrgId: orgId, confirmation: CREATE_ORGANIZATION_CONFIRMATION, name: 'Made' }, 'organization', 'create', orgId],
    ] as const) {
      // An organization is made only while isolation is on.
      if (action === 'create') await enforced('isolation')
      const reply = await fx.call('bAdmin', 'POST', '/api/admin' + route, { body })
      expect(reply.status, reply.text).toBe(action === 'create' ? 201 : 200)
      const { rows } = await fx.db.query(
        'SELECT org_id, org_attribution FROM audit_logs WHERE resource_type = $1 AND action = $2 AND resource_id = $3', [type, action, resource])
      expect(rows, route).toEqual([{ org_id: null, org_attribution: 'platform' }])
    }
  })
})
