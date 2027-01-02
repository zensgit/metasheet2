import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { markSessionJwtRequest } from '../../src/auth/session-request-mark'
import { ConnectionPool, poolManager } from '../../src/integration/db/connection-pool'
import { markRequestStrict } from '../../src/org/multi-org-mode'
import { createMultitableAiRoutes } from '../../src/routes/multitable-ai'
import { strictSessionOrgMiddleware } from '../../src/routes/strict-session-org-middleware'
import {
  BulkFillJobService, insertBulkJobHeader, insertBulkJobRowsPending, readBulkJobHeader, readBulkJobRows,
} from '../../src/services/ai-bulk-job-service'
import { TaskNotificationDeliveryWorker } from '../../src/services/task-notification-delivery-worker'
import { insertTaskNotificationDeliveries } from '../../src/services/task-notification-producer'
import { planTaskEventDeliveries, TASK_NOTIFICATION_CHANNEL_DINGTALK } from '../../src/tasks/task-notifications'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { LOCAL_AI_BASE_URL, localAiRoutingPolicyPath } from '../utils/ai-routing-policy-fixture'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

// Room admission and existing realtime connections are covered by MO-H3.
// Task notifications send text only. The downloadable result here is the AI job's review page.
const events = ['organization suspended', 'person left', 'home organization changed'] as const
type Loss = typeof events[number]

suite('lost rights across queued work, delivery and result download', () => {
  const org = 'work-a', other = 'work-b', sheetId = 'work-sheet', fieldId = 'summary'
  let scratch: MigratedScratchDatabase
  let db: ConnectionPool
  let actorId: string
  const query = (sql: string, params?: unknown[]) => db.query(sql, params)

  beforeAll(async () => {
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('MULTITABLE_AI_ENABLED', '1')
    vi.stubEnv('MULTITABLE_AI_PROVIDER', 'anthropic')
    vi.stubEnv('MULTITABLE_AI_API_KEY', 'test-only')
    vi.stubEnv('MULTITABLE_AI_MODEL', 'claude-sonnet-4-6')
    vi.stubEnv('MULTITABLE_AI_CONFIRM_LIVE_REQUESTS', '1')
    vi.stubEnv('MULTITABLE_AI_BASE_URL', LOCAL_AI_BASE_URL)
    vi.stubEnv('MULTITABLE_AI_ROUTING_POLICY', localAiRoutingPolicyPath())
    scratch = await createMigratedScratchDatabase(baseUrl!, 'lostrights')
    db = new ConnectionPool({ connectionString: scratch.url })
    vi.spyOn(poolManager, 'get').mockReturnValue(db)
    await query("INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test'), ($2, 'auto', 'test')", [org, other])
    await query("INSERT INTO meta_bases (id, name, workspace_id, org_id) VALUES ('work', 'work', 'work', $1)", [org])
    await query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, 'work', $1)", [sheetId])
    await query("INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT DO NOTHING")
  }, 300_000)

  afterAll(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    db?.stopMetricsCollection()
    await db?.getInternalPool().end()
    await scratch?.drop()
  }, 60_000)

  beforeEach(async () => {
    mode.strict = true
    actorId = randomUUID()
    await query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [org])
    await query(`INSERT INTO users (id, username, email, name, password_hash, role, permissions, is_active, activation_status)
      VALUES ($1, $1, $2, $1, 'x', 'user', '["multitable:read"]', true, 'activated')`, [actorId, actorId + '@example.test'])
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [actorId, org])
  })

  async function lose(event: Loss) {
    if (event === 'organization suspended') {
      await query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [org])
      return
    }
    await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [actorId, org])
    if (event === 'home organization changed') {
      await query("UPDATE user_home_org SET org_id = $2, set_by = 'test' WHERE user_id = $1", [actorId, other])
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [actorId, other])
    }
  }

  async function queueTask(duringPrepare?: () => Promise<void>) {
    const taskId = randomUUID()
    await query('INSERT INTO tasks (id, org_id, title, created_by) VALUES ($1, $2, $1, $3)', [taskId, org, actorId])
    const plans = planTaskEventDeliveries({
      orgId: org, taskId, eventId: randomUUID(), event: 'commented', actorId: 'commenter',
      recipients: [{ userId: actorId, recipientRole: 'creator' }], channels: [TASK_NOTIFICATION_CHANNEL_DINGTALK],
    })
    expect(await insertTaskNotificationDeliveries({ query }, plans)).toBe(1)
    const send = vi.fn(async () => ({ ok: true as const }))
    const prepare = vi.fn(async () => {
      await duringPrepare?.()
      return { ok: true as const, send }
    })
    const worker = new TaskNotificationDeliveryWorker({
      query, channels: [{ name: TASK_NOTIFICATION_CHANNEL_DINGTALK, prepare }],
      env: { TASKS_ENABLED: 'true', TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED: 'true' },
      now: () => new Date(Date.now() + 1000),
    })
    return { worker, prepare, send }
  }

  async function queueJob(afterFirstCall?: () => Promise<void>) {
    const jobId = randomUUID()
    const rows = ['first', 'second'].map(recordId => ({ recordId, prompt: 'Summarize this row.', version: 1, masked: false }))
    const fetchFn = vi.fn(async () => {
      if (fetchFn.mock.calls.length === 1) await afterFirstCall?.()
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: 'review value' }], usage: { input_tokens: 10, output_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const service = new BulkFillJobService({ pool: db, fetchFn })
    await insertBulkJobHeader(query, { jobId, actorId, sheetId, fieldId, scopeFingerprint: jobId, total: rows.length })
    await insertBulkJobRowsPending(query, jobId, rows.map(({ recordId }, ordinal) => ({
      recordId, ordinal, state: 'pending', currentValue: 'original',
    })))
    service.registerPlan(jobId, { actorId, sheetId, fieldId, rows, authenticatedTenantId: org })

    const app = express()
    let sessionOrg: string | undefined
    app.use((req, _res, next) => {
      markSessionJwtRequest(req)
      markRequestStrict(req, mode.strict)
      Object.assign(req, { user: { id: actorId }, authenticatedTenantId: sessionOrg })
      next()
    })
    app.use(strictSessionOrgMiddleware(query))
    app.use('/api/multitable', createMultitableAiRoutes({ fetchFn, bulkJobService: service }))
    const get = (suffix: string, actingOrg?: string) => {
      sessionOrg = actingOrg
      return request(app).get(`/api/multitable/sheets/${sheetId}/ai/shortcut/bulk-job/${jobId}${suffix}`)
    }
    return { jobId, fetchFn, get, run: () => service.runJob(jobId) }
  }

  async function expectStopped(job: Awaited<ReturnType<typeof queueJob>>, calls: number) {
    await job.run()
    expect(job.fetchFn).toHaveBeenCalledTimes(calls)
    expect(await readBulkJobHeader(query, job.jobId)).toMatchObject({ status: 'errored', generated: calls })
    const rows = await readBulkJobRows(query, job.jobId, null, 2)
    expect(rows.map(row => row.state)).toEqual([calls ? 'generated' : 'pending_not_generated', 'pending_not_generated'])
  }

  for (const role of ['member', 'platform administrator']) {
    describe(role, () => {
      beforeEach(async () => {
        if (role === 'platform administrator') {
          await query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [actorId])
        }
      })

      it.each(events)('task queued before %s skips preparation', async event => {
        const task = await queueTask()
        await lose(event)
        expect(await task.worker.runBatch()).toMatchObject({ claimed: 1, skipped: 1 })
        expect(task.prepare).not.toHaveBeenCalled()
        expect(task.send).not.toHaveBeenCalled()
      })

      it.each(events)('task delivery stops after %s during preparation', async event => {
        const task = await queueTask(() => lose(event))
        expect(await task.worker.runBatch()).toMatchObject({ claimed: 1, skipped: 1 })
        expect(task.prepare).toHaveBeenCalledOnce()
        expect(task.send).not.toHaveBeenCalled()
      })

      it.each(events)('AI job queued before %s makes no provider calls', async event => {
        const job = await queueJob()
        await lose(event)
        await expectStopped(job, 0)
      })

      it.each(events)('AI delivery stops after %s during the first call', async event => {
        await expectStopped(await queueJob(() => lose(event)), 1)
      })

      it.each(events)('AI job and result are unavailable after %s', async event => {
        const job = await queueJob()
        await job.run()
        expect((await job.get('', org)).body).toMatchObject({ generated: 2 })
        expect((await job.get('/rows', org)).text).toContain('review value')
        await lose(event)
        for (const suffix of ['', '/rows']) {
          const stale = await job.get(suffix, org)
          expect(stale.status).toBe(403)
          expect(stale.body.error.code).toBe(event === 'organization suspended' ? 'ORG_NOT_ACTIVE' : 'SESSION_ORG_REQUIRED')
          expect((await job.get(suffix)).status).toBe(403)
          if (event === 'home organization changed') {
            const reply = await job.get(suffix, other)
            expect(reply.status).toBe(404)
            expect(reply.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'Bulk job not found: ' + job.jobId } })
          }
        }
      })
    })
  }

  it('stops before another call when the member loses sheet read access', async () => {
    const job = await queueJob(async () => {
      await query("UPDATE users SET permissions = '[]' WHERE id = $1", [actorId])
    })
    await expectStopped(job, 1)
  })

  it('stops before another call when the sheet leaves the original organization', async () => {
    await query("INSERT INTO meta_bases (id, name, workspace_id, org_id) VALUES ('other', 'other', 'other', $1)", [other])
    const job = await queueJob(async () => {
      await query("UPDATE meta_sheets SET base_id = 'other' WHERE id = $1", [sheetId])
    })
    try {
      await expectStopped(job, 1)
    } finally {
      await query("UPDATE meta_sheets SET base_id = 'work' WHERE id = $1", [sheetId])
    }
  })

  it('delivers a local task to an active member', async () => {
    const task = await queueTask()
    expect(await task.worker.runBatch()).toMatchObject({ sent: 1 })
    expect(task.send).toHaveBeenCalledOnce()
  })

  it('keeps compatibility delivery and owner access independent of organization status and claim', async () => {
    mode.strict = false
    const task = await queueTask()
    const job = await queueJob()
    await lose('organization suspended')
    expect(await task.worker.runBatch()).toMatchObject({ sent: 1 })
    await job.run()
    expect(job.fetchFn).toHaveBeenCalledTimes(2)
    expect((await job.get('/rows', other)).text).toContain('review value')
  })
})
