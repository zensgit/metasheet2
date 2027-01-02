/** MO-H10-P: object cases of the stock-preparation hand-over rows that name a batch (MX-21). */
import { vi } from 'vitest'
import { HANDOFF_CASES, HANDOFF_ENV } from '../org-isolation/object-cases/h10p-actions-handoffs'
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

describeObjectCases('MO-H10-P object cases: stock-preparation hand-overs', HANDOFF_CASES, {
  open: async () => ({ env: HANDOFF_ENV }),
})
