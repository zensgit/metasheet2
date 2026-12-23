# My to-dos · Complete one assigned task

A user can complete their own pending assignment from a task row. The title still opens details. The task domain owns authorization and the completion transaction. No approval decisions, batch operations, new permission, schema change or outbound integration.

| Gate | Acceptance |
| --- | --- |
| B2.1 Eligibility | Offer completion on navigable personal task rows in the platform shell with tasks enabled and read and write access. Refuse a stale or mismatched item. Check fresh detail, row ability, open state and the viewer's unfinished assignment before sending. Any-mode completion affects the whole task. Require a separate inline confirmation and recheck detail. |
| B2.2 Atomic write | Reuse the completion endpoint with a pending precondition. Require both read and write permissions on the pending request. Under the organization lock recheck the viewer's unfinished assignment, open state, version and completion mode. Reject malformed conditions and stale requests without writes or notifications. Keep existing task detail calls unchanged. |
| B2.3 Result | A successful personal completion may leave an all-mode task open. Refresh the list and counts for the current viewer. Preserve search, source and sort when integrated with the work center. A failed refresh never implies an empty list. |
| B2.4 Races | One in-flight operation. On access loss, conflict or an uncertain response, re-read without repeating the write. Account changes and unmount retire old requests, including delayed authorization failures. |
| B2.5 Evidence | Focused task and to-do tests, real database negative controls, Chromium, Firefox and WebKit with synthetic users. Verify both main and the work center combination. |

### B5 · Retire actions when a source disappears

Retire pending task detail reads and confirmations when a current refresh loses the task source, reports it unavailable or fails entirely (including 403 on the last readable source). Keep the result of an already settled write. A late detail response cannot submit, and a restored row with the same ID needs a new confirmation. Ignore superseded reads. The server remains responsible for authorizing every write.
