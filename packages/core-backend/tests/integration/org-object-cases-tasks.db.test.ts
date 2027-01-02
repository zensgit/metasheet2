/** MO-S3 preparation: object cases of the task rows (MX-16). */
import { vi } from 'vitest'
import { describeObjectCases } from '../org-isolation/object-cases/runner'
import { TASK_CASES } from '../org-isolation/object-cases/tasks'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

describeObjectCases('MO-S3 object cases: tasks', TASK_CASES)
