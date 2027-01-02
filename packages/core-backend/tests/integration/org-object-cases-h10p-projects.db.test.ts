/** MO-H10-P, group `projects`: object cases of the stock-preparation project routes. */
import { vi } from 'vitest'
import { PROJECT_CASES } from '../org-isolation/object-cases/h10p-projects'
import { projectsEnv } from '../org-isolation/object-cases/h10p-projects-world'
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

describeObjectCases('MO-H10-P object cases: stock-preparation projects', PROJECT_CASES, {
  open: async () => ({ env: projectsEnv() }),
})
