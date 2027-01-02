/** MO-S3 preparation: object cases of the learning center's administrator and author rows (MX-28). */
import { vi } from 'vitest'
import { ELEARNING_ADMIN_CASES } from '../org-isolation/object-cases/elearning-admin'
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

// The switches of the learning center are all on in the fixture's environment.
describeObjectCases('MO-S3 object cases: learning center, administrator and author', ELEARNING_ADMIN_CASES)
