import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Request, RequestHandler, Response } from 'express'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { ensureCanonicalUserOrgsTable } from '../../src/db/migrations/_ensure-user-orgs'
import { up as installRegistry } from '../../src/db/migrations/zzzz20260413130000_create_platform_app_instances'
import { up as installJobs } from '../../src/db/migrations/zzzz20260826160000_create_elearning_jobs'
import {
  createElearningAppInstallationRouter,
  requireElearningAppInstallation,
  requireElearningEnabled,
} from '../../src/routes/elearning-app-installation'
import { changeElearningAppInstallation, readElearningAppInstallation } from '../../src/services/elearning-app-installation'
import type { ElearningAdminAccessDb, ElearningAdminAccessQueryable } from '../../src/services/elearning-admin-access'
import { dropScratchDatabase } from '../helpers/scratch-database'

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) throw new Error('installation gate requires DATABASE_URL; refusing skip-shaped green')
const admin = new Pool({ connectionString: DATABASE_URL, max: 1 })
const name = `elearning_app_${randomUUID().replaceAll('-', '')}`
let pool: Pool
let schema: Kysely<unknown>
let created = false
const require = createRequire(import.meta.url)
const { CLAIM_SQL } = require('../../../../plugins/plugin-elearning/lib/jobs.cjs') as { CLAIM_SQL: string }
const version = expect.stringMatching(/^[a-f0-9]{64}$/)
const OFF = { assignment: false, reminder: false, retake: false, completion: false, overdue: false, exception: false }

function database(afterMembership?: () => Promise<void>): ElearningAdminAccessDb {
  return {
    query: (text, args) => pool.query(text, args),
    transaction: async (handler) => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const tx: ElearningAdminAccessQueryable = {
          query: async (text, args) => {
            const result = await client.query(text, args)
            if (text.includes('FROM user_orgs') && afterMembership) await afterMembership()
            return result
          },
        }
        const result = await handler(tx)
        await client.query('COMMIT')
        return result
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    },
  }
}

beforeAll(async () => {
  await admin.query(`CREATE DATABASE "${name}"`)
  created = true
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  pool = new Pool({ connectionString: url.toString(), max: 6 })
  schema = new Kysely({ dialect: new PostgresDialect({ pool }) })
  await ensureCanonicalUserOrgsTable(schema)
  await installRegistry(schema)
  await installRegistry(schema)
  await installJobs(schema)
}, 30_000)

afterAll(async () => {
  if (schema) await schema.destroy()
  else if (pool) await pool.end()
  try {
    if (created) {
      const outcome = await dropScratchDatabase(admin, name)
      expect(outcome.forced).toBe(false)
      expect((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rows).toEqual([])
      expect((await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname = $1', [name])).rows).toEqual([])
    }
  } finally { await admin.end() }
}, 30_000)

async function actor(orgId: string) {
  await pool.query('INSERT INTO user_orgs(user_id,org_id) VALUES ($1,$2)', ['admin', orgId])
  return { orgId, actorId: 'admin', isGlobalAdmin: true }
}

test('canonical registry: default absent, concurrent install, explicit enable and retained disable', async () => {
  const input = await actor('install')
  const db = database()
  expect(await readElearningAppInstallation(db, input.orgId)).toEqual({ status: 'not-installed', notificationsEnabled: false })
  expect(await Promise.all([changeElearningAppInstallation(db, input), changeElearningAppInstallation(db, input)]))
    .toEqual(Array(2).fill({ status: 'inactive', notificationsEnabled: false, onboardingDingTalk: OFF, configurationVersion: version }))
  await changeElearningAppInstallation(db, input, { enabled: true, notificationsEnabled: true })
  expect(await changeElearningAppInstallation(db, input)).toEqual({
    status: 'active', notificationsEnabled: true, onboardingDingTalk: OFF, configurationVersion: version,
  })
  expect(await changeElearningAppInstallation(db, input, { enabled: false, notificationsEnabled: true }))
    .toEqual({ status: 'inactive', notificationsEnabled: false, onboardingDingTalk: OFF, configurationVersion: version })
  expect((await pool.query('SELECT count(*)::int n FROM platform_app_instances WHERE workspace_id=$1', [input.orgId])).rows).toEqual([{ n: 1 }])
})

test('legacy organizations inherit only an already active assignment choice, scoped to the current organization', async () => {
  const db = database()
  const on = await actor('legacy-on')
  const off = await actor('legacy-off')
  for (const input of [on, off]) {
    await pool.query(`INSERT INTO platform_app_instances
      (tenant_id,workspace_id,app_id,plugin_id,project_id,status,config_json)
      VALUES ($1,$1,'elearning','plugin-elearning',$1,'active',
        jsonb_build_object('notificationsEnabled',$2::boolean,'unrelated',true))`, [input.orgId, input === on])
    expect(await readElearningAppInstallation(db, input.orgId))
      .toEqual({ status: 'active', notificationsEnabled: input === on, configurationVersion: version })
  }
  const before = await snapshotRow(off.orgId)
  const enable = { enabled: true, notificationsEnabled: true }
  const selected = { ...OFF, assignment: true }
  expect((await changeElearningAppInstallation(db, on, enable)).onboardingDingTalk).toEqual(selected)
  expect((await snapshotRow(on.orgId))[0].config_json).toEqual({
    unrelated: true, notificationsEnabled: true, onboardingDingTalk: selected,
    onboardingDingTalkSince: { assignment: '1970-01-01T00:00:00.000Z' },
  })
  expect(await snapshotRow(off.orgId)).toEqual(before)
  expect((await changeElearningAppInstallation(db, off, enable)).onboardingDingTalk).toEqual(OFF)
})

test('effective opt-ins get individual cutoffs, including legacy writes and reactivation', async () => {
  const db = database()
  const input = await actor('ding-switches')
  const enable = { enabled: true, notificationsEnabled: true }
  const preferences = { ...OFF, assignment: true, reminder: true }
  const config = async () => (await snapshotRow(input.orgId))[0].config_json
  const iso = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/)
  await changeElearningAppInstallation(db, input)
  await Promise.all([
    changeElearningAppInstallation(db, input, { ...enable, onboardingDingTalk: preferences }),
    changeElearningAppInstallation(db, input, enable),
  ])
  expect(await config()).toEqual({
    notificationsEnabled: true, onboardingDingTalk: preferences, onboardingDingTalkSince: { assignment: iso, reminder: iso },
  })
  // Use a known old timestamp without relying on wall-clock sleeps or machine speed.
  const old = '2020-01-01T00:00:00.000Z'
  await pool.query(`UPDATE platform_app_instances
    SET config_json = jsonb_set(config_json, '{onboardingDingTalkSince}', $2::jsonb)
    WHERE tenant_id=$1 AND workspace_id=$1`, [input.orgId, JSON.stringify({ assignment: old, reminder: old })])
  const edited = { ...preferences, assignment: false, exception: true }
  await changeElearningAppInstallation(db, input, { ...enable, onboardingDingTalk: edited })
  const since = (await config()).onboardingDingTalkSince
  expect(since).toEqual({ reminder: old, exception: iso })
  await changeElearningAppInstallation(db, input, { ...enable, onboardingDingTalk: preferences })
  const changed = (await config()).onboardingDingTalkSince
  expect(changed).toEqual({ assignment: iso, reminder: old })
  expect(changed.assignment > old).toBe(true)
  await changeElearningAppInstallation(db, input, { ...enable, notificationsEnabled: false })
  expect(await config()).toEqual({ notificationsEnabled: false, onboardingDingTalk: preferences, onboardingDingTalkSince: {} })
  await changeElearningAppInstallation(db, input, enable)
  expect((await config()).onboardingDingTalkSince.reminder > old).toBe(true)
  await changeElearningAppInstallation(db, input, { ...enable, enabled: false })
  expect((await config()).onboardingDingTalkSince).toEqual({})
  await changeElearningAppInstallation(db, input, enable)
  expect((await config()).onboardingDingTalkSince).toEqual({ assignment: iso, reminder: iso })
})

test('an old page or a different organization cannot re-enable a disabled installation', async () => {
  const db = database()
  const a = await actor('concurrent-a')
  const b = await actor('concurrent-b')
  const command = { enabled: true, notificationsEnabled: true }
  const old = await changeElearningAppInstallation(db, a)
  const other = await changeElearningAppInstallation(db, b)
  const current = await changeElearningAppInstallation(db, a, { ...command, expectedVersion: old.configurationVersion })
  const stale = { ...command, onboardingDingTalk: { ...OFF, completion: true }, expectedVersion: current.configurationVersion }
  const disabled = await changeElearningAppInstallation(db, a, { enabled: false, notificationsEnabled: false })
  for (const target of [a, b]) {
    await expect(changeElearningAppInstallation(db, target, stale)).rejects.toMatchObject({ code: 'configuration_changed' })
  }
  expect(await readElearningAppInstallation(db, a.orgId)).toEqual(disabled)
  expect(await readElearningAppInstallation(db, b.orgId)).toEqual(other)
})

test('foreign tenant collision is not adopted or overwritten', async () => {
  const input = await actor('collision')
  await pool.query(`INSERT INTO platform_app_instances
    (tenant_id,workspace_id,app_id,plugin_id,project_id,status,config_json)
    VALUES ('foreign','collision','elearning','plugin-elearning','foreign','active','{"notificationsEnabled":true}')`)
  await expect(changeElearningAppInstallation(database(), input)).rejects.toMatchObject({ code: 'unavailable' })
  expect((await pool.query("SELECT tenant_id FROM platform_app_instances WHERE workspace_id='collision'")).rows).toEqual([{ tenant_id: 'foreign' }])
})

test('worker admission excludes inactive/missing orgs before claiming; notification opt-in is independent', async () => {
  const input = await actor('worker')
  await changeElearningAppInstallation(database(), input)
  await pool.query(`INSERT INTO elearning_jobs(org_id,kind,occurrence_key,ref,payload,due_at)
    VALUES ('worker','assignment_reminder','a','a','{}',now()),
      ('worker','exam_attempt_expiry','b','b','{}',now()),
      ('missing','exam_attempt_expiry','c','c','{}',now())`)
  const args = [['assignment_reminder', 'exam_attempt_expiry'], 16, 60_000, 'test-worker', 8]
  expect((await pool.query(CLAIM_SQL, args)).rows).toEqual([])
  await changeElearningAppInstallation(database(), input, { enabled: true, notificationsEnabled: false })
  const claimed = await pool.query(CLAIM_SQL, args)
  expect(claimed.rows.map((row) => row.kind)).toEqual(['exam_attempt_expiry'])
  await changeElearningAppInstallation(database(), input, { enabled: true, notificationsEnabled: true })
  expect((await pool.query(CLAIM_SQL, args)).rows.map((row) => row.kind)).toEqual(['assignment_reminder'])
})

test('membership revocation waits for admitted installation transaction (not merely KEY SHARE)', async () => {
  const input = await actor('membership')
  let release!: () => void
  let admitted!: () => void
  const admission = new Promise<void>((resolve) => { admitted = resolve })
  const barrier = new Promise<void>((resolve) => { release = resolve })
  const install = changeElearningAppInstallation(database(async () => { admitted(); await barrier }), input)
  await admission
  const revoke = await pool.connect()
  const pid = (await revoke.query('SELECT pg_backend_pid() pid')).rows[0].pid
  const update = revoke.query("UPDATE user_orgs SET is_active=false WHERE org_id='membership'")
  try {
    let blocked = false
    for (let i = 0; i < 100; i++) {
      blocked = (await pool.query('SELECT cardinality(pg_blocking_pids($1)) > 0 blocked', [pid])).rows[0].blocked
      if (blocked) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(blocked).toBe(true)
  } finally { release(); await install; await update; revoke.release() }
  await expect(changeElearningAppInstallation(database(), input)).rejects.toMatchObject({ code: 'forbidden' })
})

/**
 * Drives a production middleware in process, with no listening socket (real-DB suites stay free of
 * HTTP transports): resolves with the answer it sent, or with `next: true` when it passed the
 * request on. `json` is the only response method the installation surface uses.
 */
function drive(handler: RequestHandler, input: { method: 'GET' | 'POST' | 'PUT'; url: string; body?: unknown }) {
  return new Promise<{ status: number; body: unknown; next: boolean }>((resolve, reject) => {
    const answer = { status: 200, body: undefined as unknown, next: false }
    const req = { method: input.method, url: input.url, originalUrl: input.url, headers: { authorization: 'admin' }, body: input.body }
    const res = {
      status(code: number) { answer.status = code; return res },
      json(payload: unknown) { answer.body = payload; resolve(answer); return res },
      setHeader() { return res },
    }
    try {
      handler(req as unknown as Request, res as unknown as Response, (error?: unknown) => {
        if (error) { reject(error); return }
        answer.next = true
        resolve(answer)
      })
    } catch (error) { reject(error) }
  })
}

/** The production installation router and business gate over the real table; only authentication is injected. */
function installationSurface(env: NodeJS.ProcessEnv, orgId: string) {
  const auth: RequestHandler = (req, res, next) => {
    if (!req.headers.authorization) { res.status(401).json({ error: 'unauthenticated' }); return }
    req.user = { id: 'admin', role: 'admin' } as typeof req.user
    req.authenticatedTenantId = orgId
    next()
  }
  const router = createElearningAppInstallationRouter({ getDb: () => database(), authenticate: auth, featureGate: requireElearningEnabled({ env }) })
  const gate = requireElearningAppInstallation({ getDb: () => database(), env })
  const business: RequestHandler = (req, res, next) => auth(req, res, () => gate(req, res, next))
  return { router, business }
}

async function snapshotRow(orgId: string) {
  // xmin changes on ANY update of the row, even one that rewrites identical values.
  return (await pool.query(`SELECT xmin::text AS xmin, status, config_json, metadata_json, updated_at
    FROM platform_app_instances WHERE workspace_id = $1 ORDER BY id`, [orgId])).rows
}

test('switch off: an existing ACTIVE installation is neither rewritten nor reachable; switch on: it is active again without a write', async () => {
  const input = await actor('switched-off')
  const PATH = '/api/elearning-app/installation'
  await changeElearningAppInstallation(database(), input)
  await changeElearningAppInstallation(database(), input, { enabled: true, notificationsEnabled: true })
  const before = await snapshotRow(input.orgId)
  expect(before).toHaveLength(1)
  expect(before[0]).toMatchObject({ status: 'active', config_json: { notificationsEnabled: true } })

  const off = installationSurface({}, input.orgId)
  const refused = { status: 404, body: { error: 'feature_disabled' }, next: false }
  // Soft, so that the row comparison below is evaluated even when an answer is wrong.
  expect.soft(await drive(off.router, { method: 'POST', url: PATH, body: {} })).toEqual(refused)
  for (const body of [
    { enabled: false, notificationsEnabled: false },
    { enabled: true, notificationsEnabled: false },
  ]) {
    expect.soft(await drive(off.router, { method: 'PUT', url: PATH, body })).toEqual(refused)
  }
  expect.soft(await drive(off.router, { method: 'GET', url: PATH })).toEqual(refused)
  expect.soft(await drive(off.business, { method: 'GET', url: '/api/elearning/me/courses' })).toEqual(refused)
  expect(await snapshotRow(input.orgId)).toEqual(before)

  const on = installationSurface({ ELEARNING_ENABLED: 'true' }, input.orgId)
  expect(await drive(on.router, { method: 'GET', url: PATH }))
    .toEqual({ status: 200, body: { status: 'active', notificationsEnabled: true, canManage: true }, next: false })
  expect(await drive(on.business, { method: 'GET', url: '/api/elearning/me/courses' }))
    .toEqual({ status: 200, body: undefined, next: true })
  expect(await snapshotRow(input.orgId)).toEqual(before)
})
