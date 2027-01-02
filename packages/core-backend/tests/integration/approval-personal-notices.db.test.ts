/** Only the authenticated principal and external network are simulated. All producers and deliveries use a private PG schema. */
import { randomUUID } from 'node:crypto'
import express from 'express'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { up, down } from '../../src/db/migrations/zzzz20261229130000_create_approval_personal_notices'
import { notificationTupleFingerprint } from '../../src/integrations/dingtalk/notification-fingerprint'
import { __resetWeComAppAccessTokenCacheForTests } from '../../src/integrations/wecom/client'
import { writeNotificationVerification } from '../../src/notifications/verification-evidence'
import { prepareApprovalNotice } from '../../src/services/approval-personal-channels'
import { enqueueApprovalNotice } from '../../src/services/approval-personal-enqueue'
import { runApprovalPersonalNotices, startApprovalPersonalNoticeWorker } from '../../src/services/approval-personal-worker'
import { usePinnedServer } from '../utils/pinned-server'

const state = vi.hoisted(() => ({ db: undefined as Pool | undefined, actor: '' }))
vi.mock('../../src/db/pg', () => ({
  get pool() { return state.db },
  query: (sql: string, params?: unknown[]) => state.db!.query(sql, params),
  transaction: async (fn: (client: PoolClient) => Promise<unknown>) => {
    const client = await state.db!.connect()
    try {
      await client.query('BEGIN')
      const value = await fn(client)
      await client.query('COMMIT')
      return value
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  },
}))
vi.mock('../../src/middleware/auth', () => ({
  authenticate: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.user = { id: state.actor, permissions: ['approvals:read', 'approvals:act'] } as never
    next()
  },
}))

const dbUrl = process.env.DATABASE_URL
const describeIfDatabase = dbUrl ? describe : describe.skip
const EXPECT_DB = process.env.EXPECT_DB === '1'
const itIfExpectDb = EXPECT_DB ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

const schema = `approval_notice_${randomUUID().replaceAll('-', '')}`
const tables = [
  'approval_templates', 'approval_template_versions', 'approval_published_definitions', 'approval_metrics',
  'approval_delegations', 'platform_member_group_members', 'directory_departments', 'directory_account_departments', 'org_directory_routing_policy',
  'orgs', 'users', 'user_roles', 'user_permissions', 'role_permissions', 'user_namespace_admissions', 'roles', 'user_orgs', 'approval_instances', 'approval_assignments',
  'approval_records', 'approval_reads', 'meta_record_subscription_notifications', 'attendance_requests',
  'directory_integrations', 'directory_accounts', 'directory_account_links', 'directory_integration_capabilities',
  'directory_integration_capability_history', 'notification_connection_verifications',
]

describeIfDatabase('approval personal notices with real transactions', () => {
  const pinned = usePinnedServer()
  let admin: Pool
  let db: Pool
  let migration: Kysely<unknown>
  const outbound = vi.fn()
  const send = vi.fn()
  const prepare = vi.fn()
  const run = () => runApprovalPersonalNotices(db, prepare)
  const post = (action = 'remind', body: Record<string, unknown> = {}) =>
    request(pinned.url()).post(`/api/approvals/decision/${action}`).send(body)
  const notices = async () => (await db.query(`SELECT kind, recipient_user_id, channel, status, attempts, reason
    FROM approval_personal_notices ORDER BY kind, recipient_user_id`)).rows
  const status = async () => (await db.query('SELECT status, attempts, reason FROM approval_personal_notices')).rows
  const pending = { channel: 'dingtalk', status: 'pending', attempts: 0, reason: null }

  beforeAll(async () => {
    admin = new Pool({ connectionString: dbUrl, max: 1 })
    await admin.query(`CREATE SCHEMA "${schema}"`)
    const options = `-c search_path=${schema},pg_catalog`
    db = state.db = new Pool({ connectionString: dbUrl, options, max: 6 })
    migration = new Kysely({ dialect: new PostgresDialect({ pool: db }) })
    // Copy only migrated structures, never tenant rows. Do not advance a shared audit sequence.
    expect((await db.query('SELECT current_schema() AS schema')).rows).toEqual([{ schema }])
    for (const table of tables) await db.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`)
    await db.query('CREATE SEQUENCE approval_request_no_seq')
    await db.query('CREATE SEQUENCE private_audit START WITH 9007199254740993')
    await db.query("ALTER TABLE approval_records ALTER COLUMN id SET DEFAULT nextval('private_audit')")
    await up(migration)
    const { approvalsRouter } = await import('../../src/routes/approvals')
    const app = express()
    app.use(express.json())
    app.use(approvalsRouter())
    pinned.setApp(app)
  })

  beforeEach(async () => {
    vi.resetAllMocks()
    __resetWeComAppAccessTokenCacheForTests()
    vi.stubGlobal('fetch', outbound.mockRejectedValue(new Error('unexpected network')))
    for (const key of ['EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED',
      'USER_NOTIFICATION_PREFERENCES_ENABLED', 'APPROVAL_PERSONAL_DINGTALK_ENABLED', 'APPROVAL_PERSONAL_WECOM_ENABLED',
      'APPROVAL_S1_ORG_PIN_ENABLED']) vi.stubEnv(key, 'true')
    for (const key of ['DINGTALK_APP_KEY', 'DINGTALK_CLIENT_ID', 'DINGTALK_APP_SECRET', 'DINGTALK_CLIENT_SECRET',
      'DINGTALK_NOTIFY_AGENT_ID', 'DINGTALK_AGENT_ID', 'DINGTALK_BASE_URL', 'WECOM_BASE_URL']) vi.stubEnv(key, '')
    vi.stubEnv('PUBLIC_APP_URL', 'https://app.example.test')
    send.mockResolvedValue('sent')
    prepare.mockResolvedValue({ ok: true, revalidate: async () => true, send })
    state.actor = 'requester'
    await db.query(['approval_personal_notices', ...tables].map(table => `DELETE FROM ${table}`).join(';'))
    await db.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('my-org', 'api', 'creator'), ('other', 'api', 'creator');
      INSERT INTO users (id,email,name,password_hash,role,is_active,is_admin,activation_status)
        SELECT id, id || '@example.test', id, 'x', 'user', true, false, 'activated'
        FROM unnest(ARRAY['requester','member','second','stranger']) AS t(id);
      INSERT INTO user_permissions (user_id, permission_code)
        VALUES ('requester','approvals:read'), ('member','approvals:read'), ('member','approvals:act');
      INSERT INTO user_orgs (user_id, org_id, is_active)
        SELECT id, CASE WHEN id = 'stranger' THEN 'other' ELSE 'my-org' END, true FROM users;
      INSERT INTO approval_instances (id, status, version, source_system, workflow_key, title, requester_snapshot, org_id)
        VALUES ('decision', 'pending', 7, 'platform', 'native', 'private', '{"id":"requester"}', 'my-org');
      INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id)
        VALUES ('decision','user','member'), ('decision','role','role-only')`)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    __resetWeComAppAccessTokenCacheForTests()
  })

  afterAll(async () => {
    await migration?.destroy()
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
    await admin.end()
  })

  it('preserves the inbox and rate limit, deduplicates a replay and excludes self, roles and a different org', async () => {
    await db.query(`INSERT INTO approval_assignments (instance_id,assignment_type,assignee_id,source_step) VALUES
      ('decision','user','requester',1), ('decision','user','second',1),
      ('decision','user','stranger',1)`)
    const response = await post('remind', { recipient: 'stranger', channel: 'wecom', org_id: 'other' }).expect(200)
    expect(response.body).toEqual({ ok: true, data: { id: 'decision', action: 'remind', remindedAt: expect.any(String),
      bridged: false, sourceSystem: 'platform', notifiedUserCount: 3, skippedRoleSeatCount: 1 } })
    await post().expect(429)
    const records = (await db.query('SELECT id::text FROM approval_records')).rows
    expect(records).toHaveLength(1)
    expect(BigInt(records[0].id)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))
    await enqueueApprovalNotice(db, 'decision', records[0].id)
    expect(await notices()).toEqual(['member', 'second'].map(recipient_user_id => ({ ...pending, kind: 'remind', recipient_user_id })))
    expect((await db.query('SELECT count(*)::int AS n FROM meta_record_subscription_notifications')).rows).toEqual([{ n: 3 }])
    expect(outbound).not.toHaveBeenCalled()
  })

  it('keeps the original request working with the switches off and before the queue is migrated', async () => {
    vi.stubEnv('EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'false')
    await down(migration)
    try {
      await post().expect(200)
      await run()
      expect((await db.query('SELECT user_id FROM meta_record_subscription_notifications')).rows).toEqual([{ user_id: 'member' }])
      expect(prepare).not.toHaveBeenCalled()
    } finally { await up(migration) }
  })

  it('rolls back the queue and audit together on a subsequent inbox failure', async () => {
    await db.query('ALTER TABLE meta_record_subscription_notifications ADD CONSTRAINT reject_test CHECK (false)')
    try {
      await post().expect(500)
    } finally { await db.query('ALTER TABLE meta_record_subscription_notifications DROP CONSTRAINT reject_test') }
    await run()
    expect(await notices()).toEqual([])
    expect((await db.query('SELECT id FROM approval_records')).rows).toEqual([])
    expect(prepare).not.toHaveBeenCalled()
  })

  it.each([['approve', 'approved'], ['reject', 'rejected']])('delivers legacy %s only to the original requester', async (action, kind) => {
    state.actor = 'member'
    await post(action, { version: 6, reason: 'private' }).expect(409)
    expect(await notices()).toEqual([])
    await post(action, { version: 7, reason: 'private', metadata: { recipient: 'second' } }).expect(200)
    expect(await notices()).toEqual([{ ...pending, kind, recipient_user_id: 'requester' }])
    await run()
    expect(send).toHaveBeenCalledTimes(1)
    expect(await status()).toEqual([{ status: 'sent', attempts: 1, reason: null }])
  })

  it.each([['approve', 'approved'], ['reject', 'rejected']])('routes a legacy %s through the unified actions endpoint', async (action, kind) => {
    state.actor = 'member'
    await post('actions', { action, comment: 'private', targetUserId: 'second' }).expect(200)
    expect(await notices()).toEqual([{ ...pending, kind, recipient_user_id: 'requester' }])
    await run()
    expect(send).toHaveBeenCalledTimes(1)
    expect(await status()).toEqual([{ status: 'sent', attempts: 1, reason: null }])
  })

  const api = (path: string, body: object) => request(pinned.url()).post(`/api/${path}`).send(body)
  const step = (key: string, assigneeIds = [key]) => ({
    key, type: 'approval', config: { assigneeType: 'user', assigneeIds, approvalMode: assigneeIds.length > 1 ? 'all' : 'single' },
  })

  async function createNative(steps: { key: string; type: string; config: object }[]) {
    await db.query(`INSERT INTO user_permissions (user_id, permission_code)
      VALUES ('requester','approvals:write'), ('requester','approvals:admin-templates'),
        ('second','approvals:read'), ('second','approvals:act')`)
    const nodes = [{ key: 'start', type: 'start', config: {} }, ...steps, { key: 'end', type: 'end', config: {} }]
    const template = await api('approval-templates', {
      key: 'notice-template', name: 'Synthetic',
      formSchema: { fields: [{ id: 'reason', type: 'text', label: 'Reason', required: true }] },
      approvalGraph: {
        nodes,
        edges: nodes.slice(1).map(({ key }, i) => ({ key: `e${i}`, source: nodes[i].key, target: key })),
      },
    }).expect(201)
    const templateId: string = template.body.id
    await api(`approval-templates/${templateId}/publish`, { policy: { allowRevoke: true } }).expect(200)
    const instance = await api('approvals', { templateId, formData: { reason: 'private' } }).expect(201)
    const id: string = instance.body.id
    return {
      act: (user: string, action: string, body = {}) => {
        state.actor = user
        return api(`approvals/${id}/actions`, { action, ...body }).expect(200)
      },
      remind: () => api(`approvals/${id}/remind`, {}).expect(200),
      progress: async () => (await db.query(
        'SELECT status, current_node_key, org_id FROM approval_instances WHERE id=$1', [id])).rows,
    }
  }

  it('delivers only the terminal result from a published two-seat workflow, through the real action route', async () => {
    const { act, progress } = await createNative([step('member'), step('second')])
    expect(await progress()).toEqual([{ status: 'pending', current_node_key: 'member', org_id: 'my-org' }])
    await act('member', 'approve')
    expect(await progress()).toEqual([{ status: 'pending', current_node_key: 'second', org_id: 'my-org' }])
    expect(await notices()).toEqual([])
    await act('second', 'approve')
    expect(await progress()).toEqual([{ status: 'approved', current_node_key: null, org_id: 'my-org' }])
    expect(await notices()).toEqual([{ ...pending, kind: 'approved', recipient_user_id: 'requester' }])
    await run()
    expect(send).toHaveBeenCalledTimes(1)
    expect(await status()).toEqual([{ status: 'sent', attempts: 1, reason: null }])
  })

  it('keeps a live countersignature seat after a sibling votes and skips the sibling reminder', async () => {
    const { act, remind } = await createNative([step('all', ['member', 'second'])])
    await remind()
    await act('member', 'approve')
    await run()
    expect(await notices()).toEqual([
      { ...pending, kind: 'remind', recipient_user_id: 'member', attempts: 1, status: 'skipped', reason: 'ineligible' },
      { ...pending, kind: 'remind', recipient_user_id: 'second', attempts: 1, status: 'sent' },
    ])
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare.mock.calls[0][0].recipient_user_id).toBe('second')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not carry a pending reminder across an actual transfer', async () => {
    const { act, remind } = await createNative([step('member')])
    await remind()
    await act('member', 'transfer', { targetUserId: 'second' })
    await run()
    expect(await notices()).toEqual([
      { ...pending, kind: 'remind', recipient_user_id: 'member', attempts: 1, status: 'skipped', reason: 'ineligible' },
    ])
    expect(send).not.toHaveBeenCalled()
  })

  it('notifies the requester once on automatic completion at creation', async () => {
    const { progress } = await createNative([
      { key: 'auto', type: 'approval', config: { approvalType: 'auto_approve', approvalMode: 'single' } },
    ])
    expect(await progress()).toEqual([{ status: 'approved', current_node_key: null, org_id: 'my-org' }])
    expect(await notices()).toEqual([{ ...pending, kind: 'approved', recipient_user_id: 'requester' }])
  })

  it.each([
    ['requester', 'revoke', 'revoked'], ['member', 'reject', 'rejected'],
  ])('sends %s’s %s result only to the original requester and suppresses a pending nudge', async (actor, action, kind) => {
    const { act, remind } = await createNative([step('member')])
    await remind()
    await act(actor, action, { comment: 'private' })
    await run()
    expect(await notices()).toEqual(expect.arrayContaining([
      { ...pending, kind: 'remind', recipient_user_id: 'member', attempts: 1, status: 'skipped', reason: 'ineligible' },
      { ...pending, kind, recipient_user_id: 'requester', attempts: 1, status: 'sent' },
    ]))
    expect(await notices()).toHaveLength(2)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('keeps both the template and legacy result paths available before migration when disabled', async () => {
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    vi.stubEnv('APPROVAL_PERSONAL_WECOM_ENABLED', 'false')
    await down(migration)
    try {
      const { act, progress } = await createNative([step('member')])
      await act('member', 'approve')
      expect(await progress()).toEqual([{ status: 'approved', current_node_key: null, org_id: 'my-org' }])
      await post('approve', { version: 7 }).expect(200)
      await run()
      expect(prepare).not.toHaveBeenCalled()
      expect(outbound).not.toHaveBeenCalled()
    } finally { await up(migration) }
  })

  it('makes rolled-back or uncommitted terminal changes invisible and deduplicates by instance version', async () => {
    const client = await db.connect()
    const record = async (action: string, to: string) => {
      const audit = await client.query(`INSERT INTO approval_records (instance_id, actor_id, action, from_status, to_status, to_version)
        VALUES ('decision','member',$1,'pending',$2,7) RETURNING id::text`, [action, to])
      await enqueueApprovalNotice(client, 'decision', audit.rows[0].id)
    }
    try {
      await client.query('BEGIN')
      await record('approve', 'pending')
      expect((await client.query('SELECT id FROM approval_personal_notices')).rows).toEqual([])
      await client.query("UPDATE approval_instances SET status='approved'")
      await record('approve', 'approved')
      await record('approve', 'approved')
      expect((await client.query('SELECT kind,recipient_user_id FROM approval_personal_notices')).rows)
        .toEqual([{ kind: 'approved', recipient_user_id: 'requester' }])
      await run()
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
    expect(prepare).not.toHaveBeenCalled()
    expect(await notices()).toEqual([])
  })

  it.each([
    "UPDATE approval_instances SET org_id=NULL",
    "UPDATE approval_instances SET workflow_key='approval.cancel-round'",
    "UPDATE approval_instances SET workflow_key='attendance.request'",
    "UPDATE approval_instances SET workflow_key=E'\\tattendance.request\\n'",
    "UPDATE user_orgs SET is_active=false WHERE user_id='requester'",
    "UPDATE orgs SET status='suspended' WHERE org_id='my-org'",
    "UPDATE users SET is_active=false WHERE id='member'",
  ])('does not queue outside the approval and membership boundary (%s)', async change => {
    vi.stubEnv('APPROVAL_S1_ORG_PIN_ENABLED', 'false')
    await db.query(change)
    await post().expect(200)
    expect(await notices()).toEqual([])
  })

  it.each([
    "UPDATE approval_assignments SET id=gen_random_uuid() WHERE assignee_id='member'",
    "UPDATE approval_assignments SET assignee_id='second' WHERE assignee_id='member'",
    "UPDATE approval_instances SET status='revoked'",
    "UPDATE approval_instances SET version=version-1",
    "DELETE FROM user_permissions WHERE user_id='member' AND permission_code='approvals:read'",
    "DELETE FROM user_permissions WHERE user_id='member' AND permission_code='approvals:act'",
    "UPDATE approval_instances SET org_id='other'",
    "DELETE FROM approval_records",
    "UPDATE users SET is_active=false WHERE id='member'",
    "UPDATE user_orgs SET is_active=false WHERE user_id='member'",
    "UPDATE orgs SET status='suspended' WHERE org_id='my-org'",
  ])('rechecks the business event after preparation (%s)', async change => {
    await post().expect(200)
    const revalidate = vi.fn(async () => true)
    prepare.mockImplementationOnce(async () => {
      await db.query(change)
      return { ok: true, revalidate, send }
    })
    await run()
    // The approval of another organization is not found for the notice at all. Any other change is found out afterwards.
    expect(revalidate).toHaveBeenCalledTimes(change.includes("org_id='other'") ? 0 : 1)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'ineligible' }])
  })

  it.each([
    ['member', 'requester', 'remind'],
    ['requester', 'member', 'approve'],
  ])('uses the current legacy administrator role for %s without a separate grant', async (recipient, actor, action) => {
    state.actor = actor
    await post(action, { version: 7 }).expect(200)
    await db.query('DELETE FROM user_permissions WHERE user_id = $1', [recipient])
    await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [recipient])
    await run()
    expect(await status()).toEqual([{ status: 'sent', attempts: 1, reason: null }])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('rechecks the legacy administrator role after directory lookup', async () => {
    await post().expect(200)
    await db.query("DELETE FROM user_permissions WHERE user_id = 'member'")
    await db.query("UPDATE users SET role = 'admin' WHERE id = 'member'")
    prepare.mockResolvedValueOnce({
      ok: true, send,
      revalidate: async () => {
        await db.query("UPDATE users SET role = 'user', is_admin = true WHERE id = 'member'")
        return true
      },
    })
    await run()
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'ineligible' }])
  })

  it('checks read access before preparing a result even when the requester snapshot still matches', async () => {
    state.actor = 'member'
    await post('approve', { version: 7 }).expect(200)
    await db.query("DELETE FROM user_permissions WHERE user_id='requester'")
    await run()
    expect(prepare).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'ineligible' }])
  })

  it('lets only one replica send, with a committed send state, and never retries a send timeout', async () => {
    await post().expect(200)
    send.mockImplementationOnce(async () => {
      await run()
      throw new Error('synthetic timeout')
    })
    expect((await db.query('SELECT finished_at FROM approval_personal_notices')).rows).toEqual([{ finished_at: null }])
    const running: unknown[] = []
    prepare.mockImplementationOnce(async () => ({
      ok: true,
      revalidate: async () => true,
      send: async () => {
        running.push(await status())
        return await send()
      },
    }))
    await Promise.all([run(), run()])
    await run()
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(running).toEqual([[{ status: 'sending', attempts: 1, reason: null }]])
    expect(await status()).toEqual([{ status: 'outcome_unknown', attempts: 1, reason: 'uncertain' }])
    expect((await db.query('SELECT finished_at FROM approval_personal_notices')).rows).toEqual([{ finished_at: expect.any(Date) }])
  })

  it('allows recovery before the effect fence, rejects a late owner and retires an abandoned send', async () => {
    await post().expect(200)
    const lateSend = vi.fn()
    prepare.mockImplementationOnce(async () => {
      await db.query("UPDATE approval_personal_notices SET updated_at=now()-interval '5 minutes'")
      await run()
      return { ok: true, revalidate: async () => true, send: lateSend }
    })
    await run()
    expect(lateSend).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(1)
    expect(await status()).toEqual([{ status: 'sent', attempts: 2, reason: null }])
    await db.query("UPDATE approval_personal_notices SET status='sending', updated_at=now()-interval '5 minutes'")
    await run()
    expect(send).toHaveBeenCalledTimes(1)
    expect(await status()).toEqual([{ status: 'outcome_unknown', attempts: 2, reason: 'uncertain' }])
  })

  it('bounds preparation errors, applies backoff, and retains only a fixed reason', async () => {
    await post().expect(200)
    prepare.mockRejectedValue(new Error('private'))
    for (let attempt = 1; attempt <= 3; attempt++) {
      await run()
      await run()
      expect(prepare).toHaveBeenCalledTimes(attempt)
      await db.query('UPDATE approval_personal_notices SET next_attempt_at=now()')
    }
    expect(send).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'failed', attempts: 3, reason: 'unavailable' }])
  })

  it('never reroutes, and refuses to drop nonempty delivery history', async () => {
    await post().expect(200)
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    await run()
    expect(prepare).not.toHaveBeenCalled()
    await expect(down(migration)).rejects.toMatchObject({ code: '55000' })
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'disabled' }])
  })

  it('checks freshness both at claim and after preparation', async () => {
    await post().expect(200)
    const expire = () => db.query("UPDATE approval_personal_notices SET created_at=now()-interval '2 hours'")
    prepare.mockImplementationOnce(async () => {
      await expire()
      return { ok: true, revalidate: async () => true, send }
    })
    await run()
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'stale' }])
    await db.query("UPDATE approval_personal_notices SET status='pending'")
    await run()
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(await status()).toEqual([{ status: 'skipped', attempts: 2, reason: 'stale' }])
  })

  it('uses time after the final locks, even if the notice was fresh at transaction start', async () => {
    await post().expect(200)
    prepare.mockResolvedValueOnce({
      ok: true, send,
      revalidate: async (client: PoolClient) => {
        await client.query("UPDATE approval_personal_notices SET created_at=statement_timestamp()-interval '2 hours'")
        return true
      },
    })
    await run()
    expect(send).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'stale' }])
  })

  async function bind(provider: 'dingtalk' | 'wecom', recipient = 'member') {
    const identity = { appKey: 'syntheticApp', corpId: 'myCorp', corpName: 'Example', appName: 'Approvals' }
    const config = {
      ...identity, appSecret: 'syntheticSecret', workNotificationAgentId: '123', wecomAgentId: '123',
      identityVerification: { ...identity, source: 'admin_console', appCorpId: 'myCorp', appCorpName: 'Example',
        checkedBy: 'operator', checkedAt: new Date().toISOString() },
    }
    const id = (await db.query(`INSERT INTO directory_integrations (org_id,provider,name,status,corp_id,config)
      VALUES ('my-org',$1,'Synthetic','active','myCorp',$2) RETURNING id`, [provider, config])).rows[0].id
    await db.query(`WITH account AS (
      INSERT INTO directory_accounts (integration_id,provider,corp_id,external_user_id,external_key,name,is_active)
        VALUES ($1,$2,'myCorp','externalMember','synthetic-account','Example',true) RETURNING id)
      INSERT INTO directory_account_links (directory_account_id,local_user_id,link_status)
        SELECT id,$3,'linked' FROM account`, [id, provider, recipient])
    if (provider === 'wecom') return
    await db.query(`INSERT INTO directory_integration_capabilities (integration_id,bound_provider,bound_org_id,
        notification_enabled,notification_bound_tenant,notification_bound_app_scope,revision,created_by,updated_by)
      VALUES ($1,'dingtalk','my-org',true,'myCorp','syntheticApp',1,'operator','operator')`, [id])
    const fingerprint = notificationTupleFingerprint({ ...config, agentId: '123' })
    if (!fingerprint.ok) throw new Error('invalid synthetic tuple')
    await writeNotificationVerification(db, {
      connectionId: id, provider, verifiedBy: 'operator',
      scope: { tenant: 'myCorp', appScope: 'syntheticApp' }, tupleFingerprint: fingerprint.value,
      report: { requestedLevel: 'send', reachedLevel: 'send', failure: null },
    })
  }

  const token = () => Response.json({ errcode: 0, access_token: 'synthetic', expires_in: 7200 })

  it('routes the committed nudge through the production DingTalk capability and one private work notification', async () => {
    await bind('dingtalk')
    await post().expect(200)
    expect(outbound).not.toHaveBeenCalled()
    outbound.mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json({ errcode: 0, task_id: 77 }))
    const onError = vi.fn()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const stop = startApprovalPersonalNoticeWorker(onError)
      expect(stop).toBeTypeOf('function')
      try {
        vi.advanceTimersByTime(15_000)
        await vi.waitFor(async () => {
          expect(await status()).toEqual([{ status: 'sent', attempts: 1, reason: null }])
        }, { timeout: 3_000 })
      } finally { await stop?.() }
    } finally { vi.useRealTimers() }
    expect(onError).not.toHaveBeenCalled()
    expect(outbound).toHaveBeenCalledTimes(2)
    expect(JSON.parse(outbound.mock.calls[1][1].body)).toEqual({
      agent_id: 123, userid_list: 'externalMember', to_all_user: false,
      msg: { msgtype: 'markdown', markdown: { title: '审批催办',
        text: '### 审批催办\n\n你有一项审批待处理。\n\n[查看审批](https://app.example.test/approvals/decision)' } },
    })
  })

  it.each([
    "UPDATE directory_integrations SET org_id='other'",
    "UPDATE directory_accounts SET corp_id='otherCorp'",
    "UPDATE directory_account_links SET local_user_id='second'",
    "UPDATE directory_integration_capabilities SET revision=2",
    "UPDATE notification_connection_verifications SET invalidated_at=now()",
  ])('refuses a changed DingTalk binding or authority during token acquisition (%s)', async change => {
    await bind('dingtalk')
    await post().expect(200)
    outbound.mockImplementationOnce(async () => {
      await db.query(change)
      return token()
    })
    await runApprovalPersonalNotices(db)
    expect(outbound).toHaveBeenCalledTimes(1)
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'unavailable' }])
  })

  it.each([
    ['my-org', 'MYCORP', 'second'],
    ['other', 'myCorp', 'stranger'],
  ])('rejects a second active address claim even via a different connection in %s for %s', async (org, corp, user) => {
    await bind('dingtalk')
    await post().expect(200)
    await db.query(`WITH alternate AS (
        INSERT INTO directory_integrations (org_id,provider,name,status,corp_id,config)
          VALUES ($1,'dingtalk','Alternate','active',$2,'{"appKey":"otherApp"}') RETURNING id),
      alias AS (
        INSERT INTO directory_accounts (integration_id,provider,corp_id,external_user_id,external_key,name,is_active)
          SELECT id,'dingtalk',$2,'externalMember','alternate-account','Example',true FROM alternate RETURNING id)
      INSERT INTO directory_account_links (directory_account_id,local_user_id,link_status)
        SELECT id,$3,'linked' FROM alias`, [org, corp, user])
    await runApprovalPersonalNotices(db)
    expect(outbound).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'unavailable' }])
  })

  it.each([
    "INSERT INTO directory_integrations (org_id,provider,name,status,corp_id,config) VALUES ('other','dingtalk','Elsewhere','active','myCorp','{\"appKey\":\"syntheticApp\"}')",
    "UPDATE notification_connection_verifications SET reached_level='token'",
  ])('refuses an ambiguous application or insufficient verification before requesting a token (%#)', async change => {
    await bind('dingtalk')
    await post().expect(200)
    await db.query(change)
    await runApprovalPersonalNotices(db)
    expect(outbound).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'unavailable' }])
  })

  it('observes a permission revoked during the last directory lookup', async () => {
    await post().expect(200)
    prepare.mockResolvedValueOnce({
      ok: true, send,
      revalidate: async () => {
        await db.query("DELETE FROM user_permissions WHERE user_id='member' AND permission_code='approvals:act'")
        return true
      },
    })
    await run()
    expect(send).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'ineligible' }])
  })

  it('refuses an enterprise user claimed by a second member under a case alias before calling WeCom', async () => {
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    vi.stubEnv('WECOM_AGENT_ID', '123')
    vi.stubEnv('WECOM_CORP_ID', 'myCorp')
    vi.stubEnv('WECOM_CORP_SECRET', 'synthetic')
    await bind('wecom')
    await post().expect(200)
    await db.query(`WITH alias AS (
      INSERT INTO directory_accounts (integration_id,provider,corp_id,external_user_id,external_key,name,is_active)
        SELECT integration_id,provider,corp_id,lower(external_user_id),'alias-key','Alias',true FROM directory_accounts
        RETURNING id)
      INSERT INTO directory_account_links (directory_account_id,local_user_id,link_status)
        SELECT id,'second','linked' FROM alias`)
    await runApprovalPersonalNotices(db)
    expect(outbound).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'unavailable' }])
  })

  it.each(['dingtalk', 'wecom'] as const)('blocks a %s recipient unlinked after prepare, before acquiring the send right', async provider => {
    if (provider === 'wecom') {
      vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
      vi.stubEnv('WECOM_AGENT_ID', '123')
      vi.stubEnv('WECOM_CORP_ID', 'myCorp')
      vi.stubEnv('WECOM_CORP_SECRET', 'synthetic')
    }
    await bind(provider)
    await post().expect(200)
    outbound.mockResolvedValueOnce(token())
    if (provider === 'wecom') {
      outbound.mockResolvedValueOnce(Response.json({ errcode: 0, agentid: 123, close: 0,
        allow_userinfos: { user: [] }, allow_partys: { partyid: [] }, allow_tags: { tagid: [] } }))
    }
    let prepared = false
    await runApprovalPersonalNotices(db, async row => {
      const result = await prepareApprovalNotice(row)
      prepared = result.ok
      await db.query('DELETE FROM directory_account_links')
      return result
    })
    expect(prepared).toBe(true)
    expect(outbound).toHaveBeenCalledTimes(provider === 'dingtalk' ? 1 : 2)
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'ineligible' }])
  })

  it.each(['null', '"456"'])('rejects a malformed or mismatched WeCom app pin (%#)', async pin => {
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    vi.stubEnv('WECOM_AGENT_ID', '123')
    vi.stubEnv('WECOM_CORP_ID', 'myCorp')
    vi.stubEnv('WECOM_CORP_SECRET', 'synthetic')
    await bind('wecom')
    await post().expect(200)
    await db.query("UPDATE directory_integrations SET config = jsonb_set(config, '{wecomAgentId}', $1::jsonb)", [pin])
    await runApprovalPersonalNotices(db)
    expect(outbound).not.toHaveBeenCalled()
    expect(await status()).toEqual([{ status: 'skipped', attempts: 1, reason: 'unavailable' }])
  })

  it.each([true, false])('delivers via the verified WeCom app with directory app pin = %s', async pinnedApp => {
    vi.stubEnv('APPROVAL_PERSONAL_DINGTALK_ENABLED', 'false')
    vi.stubEnv('WECOM_AGENT_ID', '123')
    vi.stubEnv('WECOM_CORP_ID', 'myCorp')
    vi.stubEnv('WECOM_CORP_SECRET', 'synthetic')
    await bind('wecom', 'requester')
    if (!pinnedApp) await db.query("UPDATE directory_integrations SET config = config - 'wecomAgentId'")
    state.actor = 'member'
    await post('reject', { version: 7, reason: 'private' }).expect(200)
    outbound.mockResolvedValueOnce(token())
      .mockResolvedValueOnce(Response.json({ errcode: 0, agentid: 123, close: 0,
        allow_userinfos: { user: [] }, allow_partys: { partyid: [] }, allow_tags: { tagid: [] } }))
      .mockResolvedValueOnce(Response.json({ errcode: 0, msgid: 'synthetic' }))
    await runApprovalPersonalNotices(db)
    expect(await notices()).toEqual([{ kind: 'rejected', recipient_user_id: 'requester', channel: 'wecom',
      status: 'sent', attempts: 1, reason: null }])
    expect(outbound).toHaveBeenCalledTimes(3)
    expect(JSON.parse(outbound.mock.calls[2][1].body)).toEqual({
      touser: 'externalMember', agentid: 123, msgtype: 'textcard', textcard: { title: '审批结果',
        description: '你发起的审批已驳回。', url: 'https://app.example.test/approvals/decision', btntxt: '查看审批' },
    })
  })
})
