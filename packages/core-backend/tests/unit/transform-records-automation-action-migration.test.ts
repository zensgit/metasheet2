import { describe, expect, it } from 'vitest'
import { ALL_ACTION_TYPES } from '../../src/multitable/automation-actions'
import { AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION } from '../../src/db/migrations/zzzz20261223120000_add_call_connection_automation_action'
import { AUTOMATION_ACTION_TYPES_WITH_TRANSFORM_RECORDS } from '../../src/db/migrations/zzzz20261223130000_add_transform_records_automation_action'

describe('transform_records automation action migration (iPaaS S4-a)', () => {
  it('allows every action type the app knows', () => {
    // An action type added to the app without its own migration turns this red.
    expect(AUTOMATION_ACTION_TYPES_WITH_TRANSFORM_RECORDS).toEqual(expect.arrayContaining(ALL_ACTION_TYPES))
  })

  it('adds one type to the previous migration and drops none', () => {
    expect([...AUTOMATION_ACTION_TYPES_WITH_TRANSFORM_RECORDS])
      .toEqual([...AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION, 'transform_records'])
  })
})
