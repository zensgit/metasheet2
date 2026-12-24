# C7 scope lock — picker continuation and readable parent title

## Scope

Frontend only, limited to `TaskPicker.vue`, a new `TaskParentLink.vue`, its minimal mount in `TasksView.vue`, and the existing detail, list, locale, and full-stack task specs. No backend, API contract, shared label, create-form, history, workflow, or gate changes.

## Picker continuation

- Parent mode filters the already authorized full candidate list, then reveals 50 rows per local page. A query change returns to the first 50; Load more reveals the next 50 without another candidate read.
- List-item mode keeps created and assigned streams independent. Each stream starts without a page argument and continues with its own `nextCursor`; when the cursor field is absent it uses the legacy raw-row offset. A null cursor ends that stream, while offset mode uses `total` to decide whether more rows may exist.
- Merge in created-then-assigned order, deduplicate by task id across both streams and all pages, and reapply `excludeIds` to every page. Continuation depends on unread server pages, not on whether the current visible page is empty after exclusion or deduplication.
- Advance offsets by raw rows read and cursors by the returned cursor. Empty pages and any cursor already seen in that stream (including A-B-A cycles) end the stream instead of looping. A transient failed continuation preserves authorized rows and can retry the same page; a 401/403/404 or a degraded org_missing/predicate_error response clears all rows and the selection, with authorization failures taking priority over transient failures. Initial-search retry behavior remains intact.
- Preserve the 300 ms debounce, request guard, focus trap, keyboard selection, and generation/identity checks. Query, route/opening, account, logout, and unmount changes invalidate pending work and clear data from the old scope. Keep the selected id as later pages append, and show ids for duplicate titles among all loaded rows.

## Parent title

- Replace only the parent link body in `TasksView.vue` with `TaskParentLink`; pass the parent id and existing identity guard, adding no view state.
- `TaskParentLink` uses `getTask(parentId, todoSessionGuard())`. Both the title and picker page requests guard against a delayed denial expiring a newer login. It initially links the safe id, then shows the authorized title (falling back to the id for a blank title).
- Every prop change and retry gets a new generation, so A-B-A id transitions and late responses cannot restore stale data. Session/storage changes clear the old title immediately and read again only under the current permitted identity; unmount retires pending work.
- Missing, forbidden, malformed, or failed reads retain the parent-id link. Transient failures offer an accessible retry without exposing an error body or retaining denied title data. Component-local zh/en copy covers retry text.

## Regression evidence

Extend `apps/web/tests/tasks-detail-m3.spec.ts` for parent paging, authorized parent titles, fallback/retry, ABA, transitions, permissions, and account changes. Extend `apps/web/tests/tasks-list-detail.spec.ts` for independent cursor/offset continuation, exclusion/deduplication, no-progress termination, denied-page priority, retry, selection, duplicate titles, and stale/account responses. Update the existing picker locale assertion in `tasks-labels.spec.ts`. Reuse the real mounted components and existing API/router/session harnesses. Test, browser, and database execution remains with Codex; this slice is code-complete only after that external verification passes.
