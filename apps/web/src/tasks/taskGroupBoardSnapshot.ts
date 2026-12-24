import {
  getTaskList,
  listTaskListGroupItems,
  listTaskListGroups,
  listTaskListItems,
  type CollectionResult,
  type GetTaskListResult,
  type TaskGroup,
  type TaskListItem,
  type TaskPlacement,
} from './tasksApi'

export interface TaskListBoardSnapshot {
  list: GetTaskListResult
  items: CollectionResult<TaskListItem>
  groups: CollectionResult<TaskGroup>
  placements: CollectionResult<TaskPlacement>
}

export async function readTaskListBoardSnapshot(
  listId: string,
  isCurrent: () => boolean,
): Promise<TaskListBoardSnapshot> {
  const [list, items, groups, placements] = await Promise.all([
    getTaskList(listId),
    listTaskListItems(listId, { isSuperseded: () => !isCurrent() }),
    listTaskListGroups(listId),
    listTaskListGroupItems(listId, { isSuperseded: () => !isCurrent() }),
  ])
  return { list, items, groups, placements }
}
