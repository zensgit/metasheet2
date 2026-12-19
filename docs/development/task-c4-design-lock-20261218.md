# Task C4 design lock — work-center reconnect recovery

## Behavior

- Use the existing `installRealtimeReconnect({ onReconnected })` hook in `useTodoCountsRealtime`. The first connect is only a subscription and must not cause an extra REST read.
- A later connect is an invalidation signal because task or approval events may have been missed while disconnected. Route it through the existing 500 ms task-signal window in both `useWorkCounts` and `TodoCenterView`; reconnect alone must therefore produce one fresh read, and task signals in the same window must not add another.
- The work-center aggregate and open-menu source breakdown use the existing generation-guarded count reads. My To-dos uses its existing guarded list read, preserving source selection and search text while replacing withdrawn rows and counts.
- Only the live socket may invalidate. Existing auth/session gates, response-generation guards and source checks remain authoritative. A retired socket or confirmed signed-out session cannot refresh; a response that loses the task source retires quick-task state; an identity transition keeps retiring prior list and quick-action work.
- When a complete list shows a task has disappeared or can no longer be completed, clear its pending confirmation and discard any late detail response. Reassignment can restore the same ID and version. Check all unfiltered rows after pagination finishes. Preserve a pending action during partial loads and interrupted pagination.
- A successful list read can reflect our own write before the POST response arrives. Keep the in-flight write and its result notice. Account changes and task-source denial still invalidate prior work.
- Keep feature/permission selection, hidden and disabled task behavior, the legacy response that omits `handler`, and the existing server/socket contracts unchanged. Add no API, event, switch or test file.
- A background read of an already populated list must keep the loading status accessible without shifting the quick action as it finishes.

## Regression gates

Extend the existing focused specs and show the new reconnect assertions red before the implementation, then green:

- `todoCountsRealtime.spec.ts`: no invalidation on initial connect; one on reconnect without a following event; a stale socket after account replacement cannot invalidate, while the replacement socket can.
- `approvalNavTodoBadge.spec.ts`: task-only aggregate recovery; mixed-source aggregate and open-menu breakdown recovery without a later event; existing permission, feature and legacy-source cases remain green.
- `TodoCenterView.spec.ts`: reconnect refreshes task/mixed-source rows and preserves search; lost task access retires an old quick action; a complete `task:ok` reconnect with the original row absent retires both a stale any-mode confirmation and a late pre-submit detail read; a later-page eligible row survives partial/search-filtered rendering; an already-sent POST still publishes its success notice; existing identity, permission and stale-response cases remain green.
- `tasks-fullstack-quick-complete.spec.ts`: after cancel, release a held real refresh between pointer down and up. The same row must enter confirmation once with no additional write.

Run from `apps/web` with focused Vitest and `--maxWorkers=1 --minWorkers=1`. DB, CI, browser and independent review remain outside this implementation slice.
