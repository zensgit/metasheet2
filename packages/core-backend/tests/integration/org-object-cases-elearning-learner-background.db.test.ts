/** MO-S3 preparation: the learner-side e-learning rows (MX-28) that a request naming an object cannot reach. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { ONE_HOME, oneHomeMode } from '../org-isolation/object-cases/home-rule'
import {
  CAPABILITIES, CLEANUP_JOB, EXPIRY_JOB, EXPORT_JOB, JOBS_TIMER, MEDIA_BOOT, MEDIA_WORKERS, REMINDER_JOB,
  checkCapabilities, checkCleanupJob, checkExpiryJob, checkExportJob, checkJobsTimer, checkMediaBoot, checkMediaWorkers,
  checkReminderJob, pauseElearningTimers,
} from '../org-isolation/object-cases/elearning-learner-background'
import { rowOf } from '../org-isolation/object-cases/runner'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

// The runner has no ffprobe; reading a video's length says nothing about organizations.
vi.mock('../../src/services/elearning-media-probe', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/elearning-media-probe')>(),
  probeElearningMediaBuffer: async () => ({ ok: true as const, durationMs: 10_000 }),
}))

const CHECKS = [
  [CAPABILITIES, checkCapabilities],
  [EXPORT_JOB, checkExportJob],
  [CLEANUP_JOB, checkCleanupJob],
  [EXPIRY_JOB, checkExpiryJob],
  [REMINDER_JOB, checkReminderJob],
  [JOBS_TIMER, checkJobsTimer],
  [MEDIA_BOOT, checkMediaBoot],
  [MEDIA_WORKERS, checkMediaWorkers],
] as const

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('e-learning background cases: DATABASE_URL is required when EXPECT_DB=1')

;(baseUrl ? describe : describe.skip)('MO-S3 object cases: e-learning jobs, timers and startup', () => {
  let fx: MultiOrgFixture
  let storage: string
  const before: Record<string, string | undefined> = {}

  beforeAll(async () => {
    storage = await mkdtemp(path.join(tmpdir(), 'mo-s3-elearning-'))
    for (const [name, value] of Object.entries({
      ELEARNING_MEDIA_STORAGE_DIR: storage,
      ELEARNING_MEDIA_MAX_OBJECT_BYTES: '1048576',
      ELEARNING_MEDIA_ORG_QUOTA_BYTES: '1073741824',
    })) {
      before[name] = process.env[name]
      process.env[name] = value
    }
    fx = await createMultiOrgFixture(baseUrl!)
    pauseElearningTimers()
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    await rm(storage, { recursive: true, force: true })
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }, 120_000)

  it('every case names a sealed row, once', () => {
    const keys = CHECKS.map(([key]) => key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys.filter(key => rowOf(key).status !== 'sealed')).toEqual([])
  })

  it.each(CHECKS.map(([key, check]) => [`${rowOf(key).caseId} ${key}`, check] as const))('%s', async (_name, check) => {
    await check(fx)
  }, 180_000)

  // The first check moves the person and settles the homes; the ones after it ran under the rule as this run says.
  it('the one-home rule stood as this run says', async () => {
    expect(await oneHomeMode(fx)).toBe(ONE_HOME)
  })
})
