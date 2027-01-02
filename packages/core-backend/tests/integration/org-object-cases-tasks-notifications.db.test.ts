/** MO-S3 preparation: object cases of the personal notification rows (MX-17). */
import { vi } from 'vitest'
import { describeObjectCases } from '../org-isolation/object-cases/runner'
import { answerForDingTalk, NOTIFICATION_CASES } from '../org-isolation/object-cases/tasks-notifications'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

describeObjectCases('MO-S3 object cases: personal notification endpoints and preferences', NOTIFICATION_CASES, {
  open: async () => {
    const restore = answerForDingTalk()
    return {
      env: {
        USER_NOTIFICATION_PREFERENCES_ENABLED: 'true',
        EXTERNAL_NOTIFICATION_DELIVERY_ENABLED: 'true',
        TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED: 'true',
      },
      close: async () => restore(),
    }
  },
})
