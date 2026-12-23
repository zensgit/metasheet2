# Task list cursor paging

The main task list and named list items keep their existing ordering: task update time descending, then task id descending. A cursor is an opaque, unpadded base64url encoding of a JSON pair containing the update timestamp and task id. SQL formats the database timestamp as UTC `YYYY-MM-DDTHH:mm:ss.ffffffZ`. The six fractional digits are retained as text; no JavaScript Date is used. SQL consumes the timestamp as a `timestamptz` parameter and compares both sort values with a strict less-than tuple condition.

The server validates canonical base64url encoding, UTF-8, the exact pair shape, a real calendar timestamp in the fixed format, and a nonempty id without control characters or invalid Unicode. Invalid cursors and requests containing both cursor and offset return 422 with `INVALID_CURSOR`. Limit validation still comes first. Without a cursor, existing limit and offset validation is unchanged. Main list paging is validated before view, status and search; named list membership is checked before paging. Existing degraded responses are unchanged.

Both endpoints fetch limit plus one rows under the current visibility and filters. The extra row is discarded. Only when that extra row exists is `nextCursor` emitted from the last returned row; otherwise it is null, including for an empty page. The existing unpaged total is counted once in the same read snapshot. The cursor condition never restricts that total. Internal timestamp text is removed from response items.

If a server answers a cursor request without `nextCursor`, as an older server would after a rollback, the web app restarts from the first page in offset mode. Deploy order therefore no longer causes skipped rows.

Offset requests remain supported and also return `nextCursor`, allowing a client to switch after its first page. The web main list uses a returned cursor for its next append and stops at null. An absent field retains the older-server offset behavior. Replacing loads still request the first page and replace the displayed rows. Named list items use the same cursor continuation, deduplication, cancellation checks and twenty-page bound; their truncation notice follows the cursor when available. Other read-all collections retain offset paging.

Each request checks current visibility, list membership and filters. A cursor is a position, not an authorization token or a persistent snapshot. If a task that has not yet been loaded is updated and moves above the cursor, it appears on the next refresh. This change deliberately does not solve that case.

No migration or index is added. An index aligned with organization and the update-time/id order may improve large-list reads, but its value depends on query plans and the view or membership predicate; database measurements are needed before proposing one.
