# C6 task activity — scope lock

## Slice
- Add authenticated `GET /api/tasks/:id/events` behind `tasks:read`. In one repeatable-read snapshot, resolve the live task with `loadTask`, enforce `view` with `assertRowAbility` (direct and list roles), then validate paging and read events.
- Return `{ items, nextCursor }`. An item exposes only `eventType`, `occurredAt`, and nullable `actorName`; no event/task/actor ids, payload, list/record ids, or secrets. Names follow task-people policy: trimmed user name only with a membership row in the task org, active or inactive; otherwise null.
- Page newest-first by `(occurred_at DESC, id DESC)`. The URL-safe continuation cursor encodes the timestamp and event ID as paging keys. It grants no read access. Reuse the strict limit and cursor codec, retain PostgreSQL microseconds with `to_char`, and use a `limit + 1` probe. Missing/invisible/deleted/cross-org tasks and malformed ids are uniform 404 before query validation. After visibility, offset alone is 422 `INVALID_OFFSET`, cursor plus offset is 422 `INVALID_CURSOR`, and malformed or repeated limit/cursor values are 422 `INVALID_LIMIT` / `INVALID_CURSOR`; offset never falls back to page one.
- Read only. No migrations, writes, flags, or generated OpenAPI artifacts. Source changes are limited to `packages/openapi/src/base.yml` and `packages/openapi/src/paths/tasks.yml` for this contract.

## UI
- Add `TaskActivity.vue` beside `TasksView.vue` and a focused `taskActivityApi.ts` sibling client; keep translations local to the component, with zh-CN/en-US copy and accessible expanded/loading/error/load-more states.
- Mount only inside successful task detail, after comments and before deletion, away from C3 create, C7 parent, and C8 board. No `labels.ts` change. Stable selectors use the `tasks-detail-activity-*` prefix for the toggle, panel, states, rows, retry, and load-more controls.
- Collapsed initially. First expansion loads page one; collapse, denial, task/identity/org change, and unmount clear data and invalidate responses. Load-more appends; transient next-page failure retains loaded rows and offers retry. Ignore stale responses and prevent duplicate requests.

## Regression placement
- Extend existing wired suites only: `tasks-api.spec.ts`, `tasks-detail-view.spec.ts`, `task-pagination.test.ts`, `task-openapi-parity.test.ts`, `task-openapi-shape.test.ts`, and real-DB `task-m4-paging-settings.db.test.ts`.
- Cover auth/read RBAC, direct and list visibility, multi-org/deleted denial, validation order, safe exact shape, actor-name policy, tie and microsecond paging, UI states/retry/append/clear/stale responses, and OpenAPI source parity counts.

Codex owns test/browser/DB execution and OpenAPI generation; this slice does not run them or modify generated outputs, workflows, C3, C7, or C8.
