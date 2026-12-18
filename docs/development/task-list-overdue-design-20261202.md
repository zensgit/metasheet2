# Task list overdue markers

Both task lists extend the row projection defined in [the task-list backend design, section 3.4](task-m4-pr3a-backend-design-20260930.md#34-清单项). The date rules follow the task feature design lock §4.4. Task status follows the G2-core design §2.

| Gate | Required behavior |
| --- | --- |
| Row contract | Both `GET /api/tasks` and `GET /api/task-lists/:id/items` retain their six keys and add nullable `due_date` (YYYY-MM-DD), `due_time` (clock time) and `time_zone` (task IANA zone). Preserve the existing scope, filters, ordering, paging and total. |
| Timed deadline | An open task shows the marker strictly after its due instant. Display that instant in the viewer's locale and zone. |
| All-day deadline | Display the stored calendar date. The marker appears when that date precedes the viewer's local day. An unavailable viewer zone falls back to the task's zone. The derived end-of-day instant has no bearing on this comparison. |
| Completion | The task's global status determines whether a row can be overdue. Completed and undated rows carry no marker. Personal pending and badge settings keep their existing meanings. |
| Surfaces | Show the localized text in assigned groups, other personal views and named lists. A list left open updates as deadlines pass. Older six-column responses retain their existing due-time display and cannot distinguish all-day deadlines for a marker. |
