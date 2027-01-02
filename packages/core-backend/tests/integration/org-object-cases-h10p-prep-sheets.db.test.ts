/** MO-H10-P object cases: stock preparation readiness reports and project-sheet settings (MX-40). */
import { vi } from 'vitest'
import { PREP_SHEET_CASES } from '../org-isolation/object-cases/h10p-prep-sheets'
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

describeObjectCases('MO-H10-P object cases: stock preparation readiness and project-sheet settings', PREP_SHEET_CASES, {
  open: async () => ({
    env: { MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED: 'true', STOCK_PREP_PULL_BATCH_ENABLED: 'true' },
  }),
})
