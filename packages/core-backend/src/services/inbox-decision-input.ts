export type InboxDecisionBinding = { version: number, definitionId: string, nodeKey: string, entryEpoch: number, assignmentId: string }

export type InboxDecisionInput = { action: 'approve' | 'reject', expected: InboxDecisionBinding, comment?: string }

const TOP_KEYS = ['action', 'expected', 'comment']
const BINDING_KEYS = ['version', 'definitionId', 'nodeKey', 'entryEpoch', 'assignmentId']

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(record: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key))
}

function readInt(value: unknown, min: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : null
}

function readKey(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value === value.trim() ? value : null
}

export function parseInboxDecision(input: unknown): InboxDecisionInput | null {
  if (!isPlain(input) || !onlyKeys(input, TOP_KEYS)) return null
  if (input.action !== 'approve' && input.action !== 'reject') return null
  if (!isPlain(input.expected) || !onlyKeys(input.expected, BINDING_KEYS)) return null
  const version = readInt(input.expected.version, 0)
  const entryEpoch = readInt(input.expected.entryEpoch, 1)
  const definitionId = readKey(input.expected.definitionId)
  const nodeKey = readKey(input.expected.nodeKey)
  const assignmentId = readKey(input.expected.assignmentId)
  if (version === null || entryEpoch === null || definitionId === null || nodeKey === null || assignmentId === null) {
    return null
  }
  const parsed: InboxDecisionInput = {
    action: input.action,
    expected: { version, definitionId, nodeKey, entryEpoch, assignmentId },
  }
  if (!Object.prototype.hasOwnProperty.call(input, 'comment')) return parsed
  if (typeof input.comment !== 'string') return null
  const comment = input.comment.trim()
  if (comment.length > 0) parsed.comment = comment
  return parsed
}
