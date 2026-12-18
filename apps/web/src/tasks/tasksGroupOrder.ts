import type { TaskGroup } from './tasksApi'
import type { BoardModel } from './tasksGroupBoard'

export interface PlannedGroupOrder {
  groupId: string
  expectedOrder: string[]
  order: string[]
}

export function planGroupOrderStep(
  groups: readonly TaskGroup[],
  groupId: string,
  step: -1 | 1,
): PlannedGroupOrder | null {
  if (groups.some((group) => group.id === null)) return null
  const expectedOrder = groups.map((group) => group.id as string)
  const from = expectedOrder.indexOf(groupId)
  const to = from + step
  if (from < 0 || to < 0 || to >= expectedOrder.length) return null
  const order = [...expectedOrder]
  ;[order[from], order[to]] = [order[to], order[from]]
  return { groupId, expectedOrder, order }
}

export function applyGroupOrder(model: BoardModel, order: readonly string[]): BoardModel {
  const byId = new Map(model.groups.map((group) => [group.id, group]))
  const groups = order.map((id, position) => {
    const group = byId.get(id)
    return group === undefined ? null : { ...group, position }
  })
  if (groups.length !== model.groups.length || groups.some((group) => group === null)) return model
  return { ...model, groups: groups as TaskGroup[] }
}
