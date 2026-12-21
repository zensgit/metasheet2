# Task C8 design lock — persistent group columns and safe board refresh

Date: 2026-12-18

## Scope lock

This slice covers only the existing list and personal grouped task boards. It persists column order through the existing `task_groups.position` column and refreshes those boards when their tasks, groups, or placements change elsewhere. It does not change task placement writes, task creation, task detail, TaskPicker, workflows, feature gates, generated OpenAPI artifacts, configuration, or database schema. No migration is required.

## Backend contract

- New actions: `PUT /api/task-lists/:id/groups/order` and `PUT /api/task-groups/order`.
- Both require the existing `tasks:write` RBAC grant. List scope additionally requires the existing `manage_groups` ability (`edit` or `owner`); personal scope is always the actor's own container in the authenticated org.
- Request body is exactly `{ expectedOrder: string[], order: string[] }`. Ids must be printable ASCII, unique, and the two arrays must contain the same ids. Unknown keys, duplicates, malformed ids, and non-permutations are `422 INVALID_GROUP_ORDER`.
- The expected ids are the client's complete baseline in displayed order. After acquiring the existing org structure lock and reloading the container, a baseline mismatch is `409 GROUP_ORDER_CONFLICT`; no rows are written. A valid target is the exact permutation of all persisted groups, including the default group whenever its row exists. The synthetic personal default is never materialized by this action; an empty stored container permits only two empty arrays.
- Success is `200 { items, total }`, with groups in persisted order. One transaction and one scoped update assign dense positions `0..n-1`. The response must contain exactly the submitted ids in submitted order, dense positions, a matching total, unique persisted ids, and exactly one default group unless the container is empty; the service and client both reject a misleading success shape. Only `task_groups.position` changes: names, timestamps, list rows, placements, task rows, and all event tables remain untouched. The existing event closed sets are unchanged.

## Client and UI

- A sibling client module owns the two write wrappers and strict response parsing. The order write and the board reads in `tasksApi.ts` capture the current session at dispatch so a late denial cannot sign out the next account.
- Native button controls move a column up or down and work with keyboard activation. Accessible names and live confirmation are bilingual. Focus returns to the moved group's corresponding usable control.
- Reorder is available only to the existing manager role on a complete, consistent board with persisted group ids. Synthetic-only, incomplete, denied, and pending boards send no order write. Optimistic column order leaves every task's group, placement order, and the default group's unsorted tail unchanged. Conflicts and invalid-order responses discard the optimistic order and reload current server state.
- A sibling refresh composable uses focus, visibility, and a 30-second visible-tab interval because no existing event covers peer group/placement changes. Automatic reads are quiet, do not acquire shared pending state, and are skipped during board writes, optimistic moves, dragging, rename/delete editing, or a non-empty create draft. An interaction that starts while an automatic read is in flight supersedes every response from that read; host confirmations, picker, member dialog, list/add drafts, and route resets advance the same generation as board interactions. List-scope automatic reads commit one classified snapshot; explicit denial/org-missing retires stale state even when items and list denials arrive in that order, while transient HTTP/transport failures preserve the last successful list, board, drafts, picker, and retry state for a later focus/timer retry. A successful complete items read retires a remove confirmation whose target disappeared. Losing `canManage` closes only that confirmation and the task picker, so restoring edit cannot revive them; unrelated pending state and drafts stay intact. Personal reads have the same transient-retention rule. Background item reads do not interrupt Load More or replace expanded results with page one; first-page automatic refresh and all manual reload behavior remain unchanged. Existing generation and identity guards discard stale answers across accounts, orgs, lists, views, and unmounts. Manual refresh remains unchanged.

## Regression coverage

Extend the already wired suites only:

- `packages/core-backend/tests/unit/task-groups.test.ts`: strict parser and exact-permutation/stale planning.
- `packages/core-backend/tests/integration/task-m4-groups.db.test.ts`: real DB success in both scopes, default inclusion, unchanged placements/events, strict negatives, duplicate/missing/foreign ids, stale and concurrent baselines, role/tenant/RBAC/missing-org coverage.
- `apps/web/tests/tasks-groups.spec.ts` and the existing label spec: real sibling client requests through the mocked transport, both board scopes, keyboard/focus/live copy, incomplete/denied/synthetic/pending skips, stale recovery, preserved item moves/tail/drafts, and automatic refresh lifecycle.

Codex owns test, browser, DB, OpenAPI generation, review, and git execution. This worktree performs implementation and static inspection only.
