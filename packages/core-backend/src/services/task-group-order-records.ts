import { parseTaskGroupOrder, planTaskGroupOrder } from '../tasks/task-group-order'
import type { TaskGroupView } from '../tasks/task-groups'
import {
  groupCondition,
  listContainer,
  loadGroups,
  toGroupView,
  userContainer,
  type Container,
} from './task-group-records'
import { fail, withOrgStructure, type Db } from './task-records'

async function reorderGroups(
  db: Db,
  container: Container,
  body: unknown,
): Promise<{ items: TaskGroupView[]; total: number }> {
  const parsed = parseTaskGroupOrder(body)
  if (!parsed.ok) fail(422, 'INVALID_GROUP_ORDER')
  const groups = await loadGroups(db, container)
  const plan = planTaskGroupOrder(groups.map((group) => group.id), parsed.value)
  if (plan.ok === false) fail(plan.reason === 'group_order_conflict' ? 409 : 422, plan.reason.toUpperCase())
  if (plan.changed) {
    const cond = groupCondition(container)
    await db.query(
      `UPDATE task_groups SET position = v.position
         FROM unnest($3::text[], $4::int[]) AS v(id, position)
        WHERE task_groups.id = v.id AND ${cond.sql}`,
      [...cond.params, plan.positions.map((entry) => entry.id), plan.positions.map((entry) => entry.position)],
    )
  }
  const persisted = plan.changed ? await loadGroups(db, container) : groups
  const ids = persisted.map((group) => group.id)
  const valid = ids.length === plan.positions.length && new Set(ids).size === ids.length &&
    ids.every((id, index) => id === plan.positions[index]?.id && persisted[index]?.position === index) &&
    (persisted.length === 0 || persisted.filter((group) => group.isDefault).length === 1)
  if (!valid) throw new Error('task group order persistence invariant failed')
  return { items: persisted.map((group) => toGroupView(container.scope, group)), total: persisted.length }
}

export function reorderTaskListGroups(input: {
  orgId: string
  actorId: string
  listId: string
  body: unknown
}): Promise<{ items: TaskGroupView[]; total: number }> {
  return withOrgStructure(input.orgId, async (db) => {
    const container = await listContainer(db, input, 'manage_groups')
    return reorderGroups(db, container, input.body)
  })
}

export function reorderUserTaskGroups(input: {
  orgId: string
  actorId: string
  body: unknown
}): Promise<{ items: TaskGroupView[]; total: number }> {
  return withOrgStructure(input.orgId, (db) => reorderGroups(db, userContainer(input), input.body))
}
