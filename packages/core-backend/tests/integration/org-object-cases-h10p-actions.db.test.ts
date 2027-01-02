/** MO-H10-P: object cases of the stock-preparation table action rows (MX-40). */
import { vi } from 'vitest'
import { ACTION_CASES, ACTION_ENV } from '../org-isolation/object-cases/h10p-actions'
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

// A case makes project sheets and jobs for its sets before it asks anything.
vi.setConfig({ testTimeout: 180_000 })

describeObjectCases('MO-H10-P object cases: stock-preparation table actions', ACTION_CASES, {
  open: async () => ({ env: ACTION_ENV }),
})
