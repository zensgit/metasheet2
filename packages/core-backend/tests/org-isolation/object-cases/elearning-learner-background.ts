/**
 * MO-S3 preparation: the learner-side e-learning rows (MX-28) that have no object in a request to probe with: the job
 * handlers, the jobs worker's timer, the media runtime's two startup rows and the capability route. Each is driven over
 * both organizations' own data: what is done for one organization reaches nothing of the other, and the same work done
 * for the owner goes through.
 */
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, vi } from 'vitest'
import type { MultiOrgFixture, ObjectSet, OrgKey } from '../../helpers/multi-org-fixture'
import {
  adminOf, ask, assign, installLearning, learnerOf, markerOf, rewrite, serviceDb, startExam, videoCourse, watch,
} from './elearning-learner-world'
import { settleHomes } from './home-rule'

export const CAPABILITIES = 'GET /api/elearning/capabilities'
const port = (file: string, registrar: string, kind: string): string =>
  `port plugins/plugin-elearning/lib/${file} ${registrar} registerJobHandler(${kind})`
export const EXPORT_JOB = port('analytics-export-worker.cjs', 'registerAnalyticsExportWorker', 'ANALYTICS_EXPORT_JOB_KIND')
export const CLEANUP_JOB = port('analytics-export-worker.cjs', 'registerAnalyticsExportWorker', 'ANALYTICS_EXPORT_CLEANUP_JOB_KIND')
export const EXPIRY_JOB = port('exam-expiry.cjs', 'registerExamExpirySettlement', 'EXAM_EXPIRY_JOB_KIND')
export const REMINDER_JOB = port('reminder-producer.cjs', 'registerAssignmentReminderProducer', 'ASSIGNMENT_REMINDER_JOB_KIND')
export const JOBS_TIMER = 'timer plugins/plugin-elearning/lib/jobs.cjs startJobsWorker setInterval((function))'
export const MEDIA_BOOT = 'start src/index.ts MetaSheetServer.startOnce bootElearningMediaRuntime({ db: poolManager.get(), logger: this.logger })'
export const MEDIA_WORKERS = 'start src/index.ts MetaSheetServer.startOnce startElearningMediaWorkers()'

// The server loads these same CommonJS singletons.
const plugin = (file: string): any => createRequire(__filename)(`../../../../../plugins/plugin-elearning/lib/${file}`)

/** The plugin's own timers would otherwise claim the jobs laid out here. Handlers stay registered. */
export function pauseElearningTimers(): void {
  plugin('jobs.cjs').stopJobsWorker()
  plugin('stats-daily-producer-runtime.cjs').stopStatsDailyProducerRuntime()
}

const SIDES = ['a', 'b'] as const

async function row(fx: MultiOrgFixture, table: string, id: string): Promise<any> {
  return (await fx.db.query(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE id = $1`, [id])).rows[0]?.row
}

/** A job as the producers write one: `org` is whose work it says it is, `ref` what it is about. */
async function job(
  fx: MultiOrgFixture, org: string, kind: string, occurrence: string, ref: string, payload: object = {},
): Promise<string> {
  const id = randomUUID()
  await fx.db.query(`INSERT INTO elearning_jobs (id, org_id, kind, occurrence_key, ref, payload, due_at)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, now() - interval '1 minute')`, [id, org, kind, occurrence, ref, JSON.stringify(payload)])
  return id
}

/** Every other job waits: a tick then runs only what the case laid out. */
async function onlyDue(fx: MultiOrgFixture, jobIds: string[]): Promise<void> {
  await fx.db.query(`UPDATE elearning_jobs SET due_at = now() + interval '30 days', lease_until = NULL
    WHERE status IN ('pending', 'failed', 'running') AND NOT (id = ANY($1::uuid[]))`, [jobIds])
  await fx.db.query(`UPDATE elearning_jobs SET due_at = now() - interval '1 minute' WHERE id = ANY($1::uuid[])`, [jobIds])
}

async function run(fx: MultiOrgFixture, jobIds: string[]): Promise<Array<{ status: string; last_error: string | null }>> {
  await onlyDue(fx, jobIds)
  const ticked = await plugin('jobs.cjs').runJobsTick({ database: fx.db, workerId: `mo-s3-${randomUUID()}`, batchSize: 64 })
  expect(ticked.claimed).toBe(jobIds.length)
  return Promise.all(jobIds.map(async id => {
    const found = await row(fx, 'elearning_jobs', id)
    return { status: found.status, last_error: found.last_error }
  }))
}
const DONE = { status: 'succeeded', last_error: null }
const refused = (code: string) => ({ status: 'failed', last_error: code })

// ---------------------------------------------------------------------------
// The capability route
// ---------------------------------------------------------------------------

const setApp = (fx: MultiOrgFixture, org: string, status: 'active' | 'inactive'): Promise<unknown> =>
  fx.db.query(`UPDATE platform_app_instances SET status = $2 WHERE workspace_id = $1 AND app_id = 'elearning'`, [org, status])

/** What decides the answer by organization is whether that organization runs the app: `a` does, `b` does not. */
export async function checkCapabilities(fx: MultiOrgFixture): Promise<void> {
  await installLearning(fx)
  const url = '/api/elearning/capabilities'
  await setApp(fx, fx.orgs.b, 'inactive')
  expect((await fx.call('moved', 'GET', url)).data, 'control: moved while still in a').toMatchObject({ enabled: true })
  await fx.moveMover()
  await settleHomes(fx)
  try {
    for (const actor of ['aMember', 'moved'] as const) {
      const reply = await fx.call(actor, 'GET', url)
      if (actor === 'aMember') expect(reply.data, 'control: the organization with the app').toMatchObject({ enabled: true })
      else expect([reply.status, reply.data?.error], 'moved: now of the organization without it').toEqual([403, 'app_not_enabled'])
    }
    const headers = { 'x-tenant-id': fx.orgs.a, 'x-org-id': fx.orgs.a }
    for (const [asked, reply] of [
      ['b', await fx.call('bMember', 'GET', url)],
      ['injected', await fx.call('bMember', 'GET', `${url}?tenantId=${fx.orgs.a}&orgId=${fx.orgs.a}`, { headers })],
    ] as const) {
      expect([reply.status, reply.data?.error], asked).toEqual([403, 'app_not_enabled'])
    }
  } finally {
    await setApp(fx, fx.orgs.b, 'active')
  }
  expect((await fx.call('bMember', 'GET', url)).data, 'control: the same request once b runs the app').toMatchObject({ enabled: true })
}

// ---------------------------------------------------------------------------
// Job handlers
// ---------------------------------------------------------------------------

async function exportOf(fx: MultiOrgFixture, side: OrgKey): Promise<string> {
  await installLearning(fx)
  const department = randomUUID()
  await fx.db.query(`INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name, is_active)
    VALUES ($1, $2, 'dingtalk', $3, $4, true)`,
  [department, fx.objects[side].ids.integration, `dep-${department}`, `${markerOf(fx, side)}-department`])
  const made = await ask(fx, adminOf(side), 'POST', '/api/elearning/admin/analytics/exports', {
    requestId: randomUUID(), departmentId: department,
    periodStart: '2026-01-01T00:00:00.000Z', periodEnd: '2026-01-02T00:00:00.000Z',
  })
  return made.exportId
}

/** The job the export request itself queued. */
async function queued(fx: MultiOrgFixture, exportId: string, kind: string): Promise<string> {
  return (await fx.db.query('SELECT id FROM elearning_jobs WHERE ref = $1 AND kind = $2 AND org_id = (SELECT org_id FROM elearning_export_jobs WHERE id = $1::uuid)',
    [exportId, kind])).rows[0].id
}

export async function checkExportJob(fx: MultiOrgFixture): Promise<void> {
  const exports = { a: await exportOf(fx, 'a'), b: await exportOf(fx, 'b') }
  const before = await row(fx, 'elearning_export_jobs', exports.b)
  const forged = await job(fx, fx.orgs.a, 'analytics_export', `export:${exports.b}`, exports.b, { exportJobId: exports.b })
  expect(await run(fx, [forged]), "a's job naming b's export").toEqual([refused('ANALYTICS_EXPORT_JOB_INVALID')])
  expect(await row(fx, 'elearning_export_jobs', exports.b), "b's export after a's job").toEqual(before)
  const own = [await queued(fx, exports.a, 'analytics_export'), await queued(fx, exports.b, 'analytics_export')]
  expect(await run(fx, own), 'control: each organization its own').toEqual([DONE, DONE])
  for (const side of SIDES) {
    expect(await row(fx, 'elearning_export_jobs', exports[side])).toMatchObject({ org_id: fx.orgs[side], status: 'succeeded' })
  }
}

export async function checkCleanupJob(fx: MultiOrgFixture): Promise<void> {
  const exports = { a: await exportOf(fx, 'a'), b: await exportOf(fx, 'b') }
  await run(fx, [await queued(fx, exports.a, 'analytics_export'), await queued(fx, exports.b, 'analytics_export')])
  // Both are past their retention: only whose job it is decides which one goes.
  await rewrite(fx, `UPDATE elearning_export_jobs SET created_at = now() - interval '3 days', completed_at = now() - interval '2 days',
    expires_at = now() - interval '1 day' WHERE id = ANY($1::uuid[])`, [[exports.a, exports.b]])
  const before = await row(fx, 'elearning_export_jobs', exports.b)
  const forged = await job(fx, fx.orgs.a, 'analytics_export_cleanup', `export:${exports.b}:cleanup`, exports.b, { exportJobId: exports.b })
  expect(await run(fx, [forged]), "a's job naming b's export").toEqual([refused('ANALYTICS_EXPORT_JOB_INVALID')])
  expect(await row(fx, 'elearning_export_jobs', exports.b), "b's export after a's job").toEqual(before)
  for (const side of SIDES) {
    expect(await run(fx, [await queued(fx, exports[side], 'analytics_export_cleanup')]), `control: ${side}`).toEqual([DONE])
    expect(await row(fx, 'elearning_export_jobs', exports[side])).toMatchObject({ status: 'expired' })
  }
}

/** A started attempt of the side's learner whose time is over. */
async function overdueAttempt(fx: MultiOrgFixture, side: ObjectSet): Promise<string> {
  const course = await videoCourse(fx, side, `${markerOf(fx, side)}-overdue-${randomUUID().slice(0, 8)}`)
  await assign(fx, side, course.versionId, learnerOf(side))
  await watch(fx, learnerOf(side), course.videoItemId)
  const { attemptId } = await startExam(fx, learnerOf(side), course.examItemId)
  await rewrite(fx, `UPDATE elearning_exam_attempts SET started_at = now() - interval '2 hours', deadline_at = now() - interval '1 hour'
    WHERE id = $1`, [attemptId])
  return attemptId
}
const expiry = (fx: MultiOrgFixture, org: string, attemptId: string): Promise<string> =>
  job(fx, org, 'exam_attempt_expiry', `attempt:${attemptId}`, attemptId)

export async function checkExpiryJob(fx: MultiOrgFixture): Promise<void> {
  const attempts = { a: await overdueAttempt(fx, 'a'), b: await overdueAttempt(fx, 'b') }
  const before = await row(fx, 'elearning_exam_attempts', attempts.b)
  expect(await run(fx, [await expiry(fx, fx.orgs.a, attempts.b)]), "a's job naming b's attempt")
    .toEqual([refused('EXAM_EXPIRY_JOB_INVALID')])
  expect(await row(fx, 'elearning_exam_attempts', attempts.b), "b's attempt after a's job").toEqual(before)
  expect(await run(fx, [await expiry(fx, fx.orgs.a, attempts.a), await expiry(fx, fx.orgs.b, attempts.b)]),
    'control: each organization its own').toEqual([DONE, DONE])
  for (const side of SIDES) {
    expect(await row(fx, 'elearning_exam_attempts', attempts[side])).toMatchObject({ org_id: fx.orgs[side], status: 'graded' })
  }
}

export async function checkReminderJob(fx: MultiOrgFixture): Promise<void> {
  const { deriveElearningAssignmentReminderOccurrenceKey } = await import('../../../src/services/elearning-assignment-reminder')
  const deadline = new Date(Date.now() + 86_400_000).toISOString()
  const windowStart = new Date(Date.now() - 3_600_000).toISOString()
  const members = {} as Record<OrgKey, { id: string; occurrence: string }>
  for (const side of SIDES) {
    const course = await videoCourse(fx, side, `${markerOf(fx, side)}-due`)
    const id = await assign(fx, side, course.versionId, learnerOf(side), deadline)
    const found = (await fx.db.query('SELECT assignment_id, user_id FROM elearning_assignment_members WHERE id = $1', [id])).rows[0]
    members[side] = {
      id,
      occurrence: deriveElearningAssignmentReminderOccurrenceKey({
        assignmentId: found.assignment_id, userId: found.user_id, windowStart,
      }),
    }
    await fx.db.query(`UPDATE platform_app_instances SET config_json = config_json || '{"notificationsEnabled":true}'::jsonb
      WHERE workspace_id = $1 AND app_id = 'elearning'`, [fx.orgs[side]])
  }
  const deliveries = async (memberId: string): Promise<any[]> => (await fx.db.query(
    `SELECT org_id, recipient_user_id FROM elearning_notification_deliveries
      WHERE assignment_member_id = $1 AND kind = 'assignment_reminder' ORDER BY org_id`, [memberId])).rows
  const remind = (org: string, side: OrgKey): Promise<string> =>
    job(fx, org, 'assignment_reminder', members[side].occurrence, members[side].id, { windowStart })

  expect(await run(fx, [await remind(fx.orgs.a, 'b')]), "a's job naming b's assignment").toEqual([refused('REMINDER_JOB_INVALID')])
  expect(await deliveries(members.b.id), 'nothing is queued for b by it').toEqual([])
  expect(await run(fx, [await remind(fx.orgs.b, 'b'), await remind(fx.orgs.a, 'a')]), 'control').toEqual([DONE, DONE])
  for (const side of SIDES) {
    expect(await deliveries(members[side].id)).toEqual([{ org_id: fx.orgs[side], recipient_user_id: fx.users[learnerOf(side)] }])
  }
}

// ---------------------------------------------------------------------------
// The jobs worker's timer
// ---------------------------------------------------------------------------

/** The real interval, claimed jobs of both organizations, and an organization that has switched the app off. */
export async function checkJobsTimer(fx: MultiOrgFixture): Promise<void> {
  await installLearning(fx)
  const jobs = plugin('jobs.cjs')
  const attempts = { a: await overdueAttempt(fx, 'a'), b: await overdueAttempt(fx, 'b'), other: await overdueAttempt(fx, 'b') }
  const own = { a: await expiry(fx, fx.orgs.a, attempts.a), b: await expiry(fx, fx.orgs.b, attempts.b) }
  const forged = await expiry(fx, fx.orgs.a, attempts.other)
  await onlyDue(fx, [own.a, own.b, forged])
  const other = await row(fx, 'elearning_exam_attempts', attempts.other)
  const status = async (id: string): Promise<string> => (await row(fx, 'elearning_jobs', id)).status
  /** One interval; the tick runs on its own, so wait for the jobs it is expected to finish. */
  async function interval(expected: string[]): Promise<void> {
    await vi.advanceTimersByTimeAsync(jobs.TICK_INTERVAL_MS)
    for (let tries = 0; tries < 300; tries += 1) {
      const states = await Promise.all(expected.map(status))
      if (states.every(state => state === 'succeeded' || state === 'failed')) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`the tick did not finish: ${await Promise.all(expected.map(status))}`)
  }

  await setApp(fx, fx.orgs.b, 'inactive')
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    expect(jobs.startJobsWorker({ api: { database: fx.db } })).toBe(true)
    await interval([own.a, forged])
    expect([await status(own.a), await status(own.b), await status(forged)], "b has the app off: its job waits")
      .toEqual(['succeeded', 'pending', 'failed'])
    expect((await row(fx, 'elearning_exam_attempts', attempts.a)).status).toBe('graded')
    expect((await row(fx, 'elearning_exam_attempts', attempts.b)).status).toBe('started')
    expect(await row(fx, 'elearning_exam_attempts', attempts.other), "b's attempt named by a's job").toEqual(other)

    await setApp(fx, fx.orgs.b, 'active')
    await interval([own.b])
    expect(await status(own.b), 'control: the same job once b runs the app').toBe('succeeded')
    expect(await row(fx, 'elearning_exam_attempts', attempts.b)).toMatchObject({ org_id: fx.orgs.b, status: 'graded' })
    expect(await row(fx, 'elearning_exam_attempts', attempts.other)).toEqual(other)
  } finally {
    jobs.stopJobsWorker()
    vi.useRealTimers()
    await setApp(fx, fx.orgs.b, 'active')
  }
}

// ---------------------------------------------------------------------------
// The media runtime
// ---------------------------------------------------------------------------

const FILE_BYTES = 500
function upload(): FormData {
  const bytes = Buffer.alloc(FILE_BYTES)
  bytes.writeUInt32BE(FILE_BYTES, 0)
  bytes.write('ftyp', 4)
  bytes.write('isom', 8)
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: 'video/mp4' }), 'lesson.mp4')
  return form
}

/**
 * The runtime the server booted at startup: an upload is filed under the session's organization, whatever the request
 * names, and counts against that organization's quota only.
 */
export async function checkMediaBoot(fx: MultiOrgFixture): Promise<void> {
  await installLearning(fx)
  const uploaded = async (org: string): Promise<any[]> => (await fx.db.query(
    'SELECT created_by FROM elearning_media WHERE org_id = $1 AND size_bytes = $2 ORDER BY created_at', [org, FILE_BYTES])).rows
  const quota = process.env.ELEARNING_MEDIA_ORG_QUOTA_BYTES
  const full = randomUUID()
  await fx.db.query(`INSERT INTO elearning_media
      (id, org_id, storage_key, mime_type, magic_mime_type, size_bytes, sha256, duration_ms, status, created_by)
    VALUES ($1, $2, $3, 'video/mp4', 'video/mp4', 100000, $4, 1000, 'ready', $5)`,
  [full, fx.orgs.a, `elearning-media/${full}.mp4`, 'c'.repeat(64), fx.users.aAdmin])
  process.env.ELEARNING_MEDIA_ORG_QUOTA_BYTES = '100100'
  try {
    const own = await fx.call('aMember', 'POST', '/api/elearning/media', { body: upload() })
    expect(own.status, `a is at its quota: ${own.text}`).toBeGreaterThanOrEqual(400)
    expect(await uploaded(fx.orgs.a)).toEqual([])
    const named = await fx.call('bMember', 'POST', `/api/elearning/media?tenantId=${fx.orgs.a}&orgId=${fx.orgs.a}`,
      { body: upload(), headers: { 'x-tenant-id': fx.orgs.a, 'x-org-id': fx.orgs.a } })
    expect(named.status, `b has its own quota: ${named.text}`).toBe(201)
    expect(await uploaded(fx.orgs.a), "b's upload naming a").toEqual([])
    expect(await uploaded(fx.orgs.b)).toEqual([{ created_by: fx.users.bMember }])
  } finally {
    process.env.ELEARNING_MEDIA_ORG_QUOTA_BYTES = quota
  }
  const control = await fx.call('aMember', 'POST', '/api/elearning/media', { body: upload() })
  expect(control.status, `control: a with room: ${control.text}`).toBe(201)
  expect(await uploaded(fx.orgs.a)).toEqual([{ created_by: fx.users.aMember }])
}

/**
 * The maintenance pass has no caller and covers every organization at once. What it removes is decided by each row's
 * own state: another organization's live video is never taken for an orphan while one organization's debris goes.
 */
export async function checkMediaWorkers(fx: MultiOrgFixture): Promise<void> {
  const { bootElearningMediaRuntime } = await import('../../../src/services/elearning-media-runtime')
  const directory = await mkdtemp(path.join(tmpdir(), 'mo-s3-workers-'))
  let tick: (() => void) | undefined
  try {
    const runtime = await bootElearningMediaRuntime({
      db: serviceDb(fx.db),
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      env: { ...process.env, ELEARNING_MEDIA_STORAGE_DIR: directory },
      timer: { setInterval: (callback: () => void) => { tick = callback; return {} }, clearInterval: () => undefined },
    })
    const store = runtime!.storage.store!
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    async function blob(key: string): Promise<void> {
      await store.put(key, Buffer.from('video'))
      await utimes(path.join(directory, key), old, old)
    }
    async function media(side: OrgKey, status: 'ready' | 'uploading', updated: Date): Promise<{ id: string; key: string }> {
      const id = randomUUID()
      const key = `elearning-media/${id}.mp4`
      await rewrite(fx, `INSERT INTO elearning_media
          (id, org_id, storage_key, mime_type, magic_mime_type, size_bytes, sha256, duration_ms, status, created_by, updated_at)
        VALUES ($1, $2, $3, 'video/mp4', 'video/mp4', 5, $4, $8, $5, $6, $7)`,
      [id, fx.orgs[side], key, 'd'.repeat(64), status, fx.users[adminOf(side)], updated, status === 'ready' ? 1000 : null])
      await blob(key)
      return { id, key }
    }
    const stale = await media('a', 'uploading', old)
    const ready = { a: await media('a', 'ready', old), b: await media('b', 'ready', old) }
    const fresh = await media('b', 'uploading', new Date())
    const orphan = `elearning-media/${randomUUID()}.mp4`
    await blob(orphan)
    const keep = { ...(await row(fx, 'elearning_media', ready.b.id)) }
    const inFlight = await row(fx, 'elearning_media', fresh.id)
    const left = async (): Promise<string[]> => (await readdir(path.join(directory, 'elearning-media'))).sort()
    const expected = [ready.a.key, ready.b.key, fresh.key].map(key => path.basename(key)).sort()

    const stop = runtime!.startWorkers()
    tick!()
    await stop()

    expect(await left(), "only a's debris and the orphan are gone").toEqual(expected)
    expect((await row(fx, 'elearning_media', stale.id)).status, 'control: the pass did run').toBe('rejected')
    expect(await row(fx, 'elearning_media', ready.b.id)).toEqual(keep)
    expect(await row(fx, 'elearning_media', fresh.id)).toEqual(inFlight)
    expect((await row(fx, 'elearning_media', ready.a.id)).status).toBe('ready')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
