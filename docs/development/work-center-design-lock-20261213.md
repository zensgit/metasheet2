# Work Center · Navigation and personal to-dos

The platform header has one direct link to My to-dos and a separate menu for the existing Approvals and Tasks routes. Each domain still owns its records, decisions and permissions. Personal reminders and unread counts remain distinct from pending totals.

| Stage | Acceptance |
| --- | --- |
| P0 · Counts | The approval page's pending and unread counts agree on reload and push, including a handler assignment, multiple matching seats and source filters. |
| P0 · Focus | Hide unsupported destinations in focused shells. Keep the route policy and existing grants. |
| P0 · Return | Return from a directly linked approval or task to the reloaded to-do list at its prior position. Ignore stale origins after session changes, other navigation or direct links. Keep cancellation links intact. |
| P1 · Header | In the platform shell show only available sources. Three approvals and five personal tasks make eight, even with one overdue reminder. Avoid partial totals on failure and discard old-session reads. |
| P1 · List | Filter by source and sort by update or due date across task pages. Exercise more than 100 tasks, overlap, failures, local calendar dates and account changes. Restore the list context after a detail visit. |
| P1 · Title search (2026-12-14) | Match a literal substring in visible approval and task titles across loaded pages. Normalize width and case and trim the query. Filter before paging, update source counts, keep header totals unchanged and distinguish no matches from incomplete results. Search changes return to page one. Restore the query on same-session detail return and clear it on session changes. Keep the query in memory only. |
| P2 · Review | Review quick actions and handler responsibilities separately. Keep the existing decision pages and exclude handler steps from approval counts in this version. |

No new write path, permission, feature switch, schema or external integration. Verify with focused web and service tests, synthetic database records and local browser checks.
