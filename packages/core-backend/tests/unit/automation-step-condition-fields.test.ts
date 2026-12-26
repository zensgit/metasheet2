/** iPaaS E2 — the save-time field check, for a branch condition that names a step instead of a field of the sheet. */
import { describe, expect, it } from 'vitest'
import { preflightAutomationConditionFields } from '../../src/multitable/automation-service'

const query = (async () => ({ rows: [{ id: 'fld_1', type: 'string' }], rowCount: 1 })) as never
const read = { type: 'call_connection', config: { stepKey: 'found' } }
const group = (fieldId: string, operator: string, value?: unknown) => ({ conjunction: 'AND', conditions: [{ fieldId, operator, ...(value === undefined ? {} : { value }) }] })
const rule = (condition: unknown, first: unknown = read) => ({ actionType: 'x', actionConfig: {}, actions: [first, { type: 'condition_branch', config: { branches: [{ key: 'a', conditions: condition, actions: [] }] } }] }) as never
const check = (actions: never, top: unknown = null) => preflightAutomationConditionFields(query, 'sheet_1', top as never, actions).then(() => 'ok', (error: Error) => error.message)

describe('the condition field check', () => {
  it.each([
    ['a count and a number', group('steps.found.output.count', 'greater_than', 3), 'ok'],
    ['a column and text', group('steps.found.output.first.code', 'equals', 'A'), 'ok'],
    ['a count and a word', group('steps.found.output.count', 'greater_than', 'many'), 'must be a number'],
    ['an ordering of text', group('steps.found.output.first.code', 'greater_than', 3), 'operator'],
    ['another spelling', group('steps.found.count', 'equals', 1), 'does not exist on sheet'],
    ['a field of the sheet', group('fld_1', 'equals', 'A'), 'ok'],
  ])('%s', async (_name, condition, message) => {
    expect(await check(rule(condition))).toContain(message)
  })

  it('knows no step in a rule that reads nothing, nor in the rule\'s own conditions', async () => {
    const asks = group('steps.found.output.count', 'greater_than', 3)
    expect(await check(rule(asks, { type: 'record_click', config: {} }))).toContain('does not exist on sheet')
    expect(await check(rule(asks), asks)).toContain('does not exist on sheet')
  })
})
