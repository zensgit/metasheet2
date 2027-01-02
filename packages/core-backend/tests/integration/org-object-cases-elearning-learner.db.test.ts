/** MO-S3 preparation: object cases of the learner-side e-learning routes (MX-28). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { vi } from 'vitest'
import { ELEARNING_LEARNER_CASES } from '../org-isolation/object-cases/elearning-learner'
import { describeObjectCases } from '../org-isolation/object-cases/runner'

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

describeObjectCases('MO-S3 object cases: e-learning, the learner side', ELEARNING_LEARNER_CASES, {
  open: async () => {
    const storage = await mkdtemp(path.join(tmpdir(), 'mo-s3-elearning-'))
    return {
      env: {
        ELEARNING_MEDIA_STORAGE_DIR: storage,
        ELEARNING_MEDIA_MAX_OBJECT_BYTES: '1048576',
        ELEARNING_MEDIA_ORG_QUOTA_BYTES: '1073741824',
      },
      close: async () => { await rm(storage, { recursive: true, force: true }) },
    }
  },
})
