/** Shared scope of the rows returned by task detail and counted on each list page.
 * $2 is the request's organization in all three reads. Bind slots and column names are internal. */
export function visibleSubtasksSql(parent: 'tasks.id' | '$1', actor: '$1' | '$3'): string {
  return `FROM tasks child
    WHERE child.parent_id = ${parent} AND child.org_id = $2 AND child.deleted_at IS NULL
      AND (child.created_by = ${actor}
        OR EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = child.id AND a.user_id = ${actor})
        OR EXISTS (SELECT 1 FROM task_followers f WHERE f.task_id = child.id AND f.user_id = ${actor})
        OR EXISTS (
          SELECT 1 FROM task_list_items i
          JOIN task_lists l ON l.id = i.list_id AND l.org_id = child.org_id
          JOIN task_list_members m ON m.list_id = l.id
          WHERE i.task_id = child.id AND m.user_id = ${actor} AND m.role IN ('owner', 'edit', 'read')
        ))`
}

export function subtaskProgressSql(actor: '$1' | '$3'): string {
  return `(SELECT json_build_object('done', count(*) FILTER (WHERE child.status = 'done'), 'total', count(*))
           ${visibleSubtasksSql('tasks.id', actor)}) AS subtask_progress`
}
