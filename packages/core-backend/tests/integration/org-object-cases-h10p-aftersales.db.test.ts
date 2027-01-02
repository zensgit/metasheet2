/** MO-H10-P: object cases of the after-sales routes on installations, settings and refund approvals (MX-42). */
import { vi } from 'vitest'
import { AFTER_SALES_CASES } from '../org-isolation/object-cases/h10p-aftersales'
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

// A write case here installs the application anew several times over.
vi.setConfig({ testTimeout: 180_000 })

describeObjectCases('MO-H10-P object cases: after-sales installations, settings and refund approvals', AFTER_SALES_CASES)
