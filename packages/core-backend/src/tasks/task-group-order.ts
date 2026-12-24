import { TASK_GROUPS_PER_SCOPE_SOFT_LIMIT } from './task-groups'
import { isValidPrintableAsciiId } from './task-ids'

export interface TaskGroupOrderInput {
  expectedOrder: string[]
  order: string[]
}

export type ParseTaskGroupOrderResult =
  | { ok: true; value: TaskGroupOrderInput }
  | { ok: false; reason: 'invalid_group_order' }

const INPUT_KEYS = ['expectedOrder', 'order'] as const

function parseIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > TASK_GROUPS_PER_SCOPE_SOFT_LIMIT) return null
  if (!value.every((id) => isValidPrintableAsciiId(id))) return null
  return new Set(value).size === value.length ? [...value] as string[] : null
}

export function parseTaskGroupOrder(body: unknown): ParseTaskGroupOrderResult {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'invalid_group_order' }
  const record = body as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== INPUT_KEYS.length || !INPUT_KEYS.every((key) => Object.prototype.hasOwnProperty.call(record, key))) {
    return { ok: false, reason: 'invalid_group_order' }
  }
  const expectedOrder = parseIds(record.expectedOrder)
  const order = parseIds(record.order)
  if (expectedOrder === null || order === null) return { ok: false, reason: 'invalid_group_order' }
  return { ok: true, value: { expectedOrder, order } }
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id))
}

export type PlanTaskGroupOrderResult =
  | { ok: true; changed: boolean; positions: Array<{ id: string; position: number }> }
  | { ok: false; reason: 'invalid_group_order' | 'group_order_conflict' }

export function planTaskGroupOrder(
  currentOrder: readonly string[],
  input: TaskGroupOrderInput,
): PlanTaskGroupOrderResult {
  if (!sameSet(input.expectedOrder, input.order)) return { ok: false, reason: 'invalid_group_order' }
  if (!sameIds(currentOrder, input.expectedOrder)) return { ok: false, reason: 'group_order_conflict' }
  return {
    ok: true,
    changed: !sameIds(currentOrder, input.order),
    positions: input.order.map((id, position) => ({ id, position })),
  }
}
