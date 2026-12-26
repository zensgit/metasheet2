import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { ALL_ACTION_TYPES } from '../../src/multitable/automation-actions'
import { AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION, down as callConnectionDown } from '../../src/db/migrations/zzzz20261223120000_add_call_connection_automation_action'
import { AUTOMATION_ACTION_TYPES_WITH_TRANSFORM_RECORDS, down as transformRecordsDown } from '../../src/db/migrations/zzzz20261223130000_add_transform_records_automation_action'

describe('transform_records automation action migration (iPaaS S4-a)', () => {
  it('allows every action type the app knows', () => {
    // An action type added to the app without its own migration turns this red.
    expect(AUTOMATION_ACTION_TYPES_WITH_TRANSFORM_RECORDS).toEqual(expect.arrayContaining(ALL_ACTION_TYPES))
  })

  it('adds one type to the previous migration and drops none', () => {
    expect([...AUTOMATION_ACTION_TYPES_WITH_TRANSFORM_RECORDS])
      .toEqual([...AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION, 'transform_records'])
  })

  // The SQL only; the real-database suite runs it against stored rules.
  it.each([
    ['call_connection', callConnectionDown],
    ['transform_records', transformRecordsDown],
  ])('undoing %s looks for the step at any depth of both columns and stops before the constraint', async (type, down) => {
    const driver = new DummyDriver()
    const connection = await driver.acquireConnection()
    const execute = vi.spyOn(connection, 'executeQuery').mockResolvedValue({ rows: [{}] })
    vi.spyOn(driver, 'acquireConnection').mockResolvedValue(connection)
    const db = new Kysely<unknown>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (handle) => new PostgresIntrospector(handle),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    await expect(down(db)).rejects.toThrow(`${type} rules still exist`)
    expect(execute.mock.calls.map(([query]) => query.sql.trim().replace(/\s+/g, ' '))).toEqual([
      'LOCK TABLE automation_rules IN ACCESS EXCLUSIVE MODE',
      `SELECT 1 FROM automation_rules WHERE action_type = '${type}'`
        + ` OR jsonb_path_exists(action_config::jsonb, '$.** ? (@.type == "${type}")')`
        + ` OR jsonb_path_exists(actions::jsonb, '$.** ? (@.type == "${type}")') LIMIT 1`,
    ])
  })
})
