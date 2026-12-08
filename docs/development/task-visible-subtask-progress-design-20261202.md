# Visible subtask progress

The personal task views, list item rows and task detail show how many of the viewer's direct subtasks are complete. A child counts once when it is live, belongs to the same organization as the parent and the viewer can see it through its creator, assignees, followers or a list that contains the child. A parent's role alone grants no access to its children. Both active and archived lists grant the existing list roles. The numerator counts children whose task status is `done`.

| Surface | Acceptance |
| --- | --- |
| Personal task views and list items | The existing paged reads include `subtask_progress: { done, total }`. Counting adds no per-row HTTP or database requests. Parent order, page totals, status and search filters retain their meanings. Child status is independent of the parent filters. |
| Rows | Show progress when there are visible children. A leaf and a parent with only hidden children render identically. An older server may omit progress. |
| Task detail | Show the completed and total counts from the same visible children rendered in the subtasks section, including zero of zero. |
| Verification | Exercise both paged reads with two readers, overlapping direct and list roles, hidden, deleted, foreign and nested children, and a change in completion status. Check Chinese and English, legacy list responses, and the two task-list layouts. |

The visibility contract is defined in [M3 backend design, 3.2 GET /api/tasks/:id](task-m3-backend-design-20260928.md#32-get-apitasksid).
