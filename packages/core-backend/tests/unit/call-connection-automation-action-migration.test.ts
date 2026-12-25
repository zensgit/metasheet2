import { describe, expect, it } from 'vitest'
import { ALL_ACTION_TYPES } from '../../src/multitable/automation-actions'
import { AUTOMATION_ACTION_TYPES_WITH_RUN_INTEGRATION_JOB } from '../../src/db/migrations/zzzz20261106111300_add_run_integration_job_automation_action'
import { AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION } from '../../src/db/migrations/zzzz20261223120000_add_call_connection_automation_action'

describe('call_connection automation action migration (iPaaS S3-a1)', () => {
  it('allows every action type the app knows', () => {
    const ADDED_BY_LATER_MIGRATIONS = new Set<string>(['transform_records'])
    expect(AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION).toEqual(expect.arrayContaining(ALL_ACTION_TYPES.filter((type) => !ADDED_BY_LATER_MIGRATIONS.has(type))))
  })

  it('adds one type to the previous migration and drops none', () => {
    expect([...AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION])
      .toEqual([...AUTOMATION_ACTION_TYPES_WITH_RUN_INTEGRATION_JOB, 'call_connection'])
  })
})
