import { describe, expect, it } from 'vitest'
import { parseInboxDecision, type InboxDecisionInput } from '../../src/services/inbox-decision-input'

const binding = {
  version: 0,
  definitionId: 'def-synth',
  nodeKey: 'node-synth',
  entryEpoch: 1,
  assignmentId: 'asg-synth',
}

const approve: InboxDecisionInput = { action: 'approve', expected: binding }

describe('parseInboxDecision', () => {
  it.each([
    ['version 0', { action: 'approve', expected: binding }, approve],
    ['reject', { action: 'reject', expected: binding }, { action: 'reject', expected: binding }],
    [
      'plain token',
      { action: 'approve', expected: { ...binding, nodeKey: 'plain-token' } },
      { action: 'approve', expected: { ...binding, nodeKey: 'plain-token' } },
    ],
    ['trimmed comment', { ...approve, comment: '  synth note  ' }, {
      ...approve,
      comment: 'synth note',
    }],
    ['empty comment', { ...approve, comment: '' }, approve],
    ['blank comment', { ...approve, comment: ' \t ' }, approve],
  ])('accepts %s', (name, input, want) => {
    expect(parseInboxDecision(input), name).toEqual(want)
  })

  it.each([
    ['invalid enum', { action: 'hold', expected: binding }],
    ['uppercase enum', { action: 'Approve', expected: binding }],
    ['version numeric string', { action: 'approve', expected: { ...binding, version: '0' } }],
    ['epoch numeric string', { action: 'approve', expected: { ...binding, entryEpoch: '1' } }],
    ['null input', null],
    ['null expected', { action: 'approve', expected: null }],
    ['null version', { action: 'approve', expected: { ...binding, version: null } }],
    ['missing action', { expected: binding }],
    ['missing expected', { action: 'approve' }],
    ['missing field', {
      action: 'approve',
      expected: { version: 0, definitionId: 'def-synth', nodeKey: 'node-synth', entryEpoch: 1 },
    }],
    ['extra top', { ...approve, extra: 'synth' }],
    ['extra binding', { action: 'approve', expected: { ...binding, extra: 'synth' } }],
    ['negative version', { action: 'approve', expected: { ...binding, version: -1 } }],
    ['epoch zero', { action: 'approve', expected: { ...binding, entryEpoch: 0 } }],
    ['fractional version', { action: 'approve', expected: { ...binding, version: 1.5 } }],
    ['padded key', { action: 'approve', expected: { ...binding, assignmentId: ' asg-synth ' } }],
    ['empty key', { action: 'approve', expected: { ...binding, definitionId: '' } }],
    ['comment number', { ...approve, comment: 1 }],
    ['json text', '{"action":"approve"}'],
    ['array', []],
  ])('rejects %s', (name, input) => {
    expect(parseInboxDecision(input), name).toBeNull()
  })
})
