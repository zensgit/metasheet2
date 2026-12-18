# C9 My To-dos search optimization — scope lock

Baseline: `2f5f35723deb`, real Vue page with 10,004 synthetic task rows. The measured query hot paths are repeated title normalization in `filteredGroups` and repeated comparator date parsing/sorting in `sorted`.

## Scope

Change only `apps/web/src/todo/views/TodoCenterView.vue` search/mapping code, the search area of `apps/web/tests/TodoCenterView.spec.ts`, and this lock. No backend, requests, debounce, global cache, C4 refresh/quick-action changes, configuration, or unrelated edits.

## Design

- Add a private normalized-title field while `applyResult()` maps each response row. Preserve the existing NFKC/lowercase substring rule and query trimming exactly.
- Cache the complete `updated` and `due` orders lazily per `groups` value with the existing `compareTodoItems`. Search/source changes filter the cached order without sorting it again; stable Array sort and the comparator retain tie, due-date, missing-date, and invalid-date behavior.
- Use `shallowRef` for `groups`: the component only replaces the complete groups/items structure in `applyResult()` or clears it, so deep row observation is unnecessary. Each task continuation and refresh replaces the structure and invalidates both derived orders; session/permission/logout clears do the same.
- Keep counts and unavailable/empty groups driven by `filteredGroups` as before. Keep source selection, query-driven page reset, paging, permissions, and quick actions unchanged.

## Regression coverage

Add a separate search describe block in the existing spec:

- Exercise normalized matching, updated-at stable ties, due ordering, and missing/invalid dates through the real component.
- Count title normalizations and `Date.parse` calls. Repeated first/repeat/clear/source/sort searches must not repeat title indexing or the active sorted order; a real result refresh must rebuild both and replace stale titles.
- Use invocation counts and DOM order only, with no timing assertions.

Codex owns test/browser execution and independent before/after measurement; this slice is code-complete without local execution by the implementer.
