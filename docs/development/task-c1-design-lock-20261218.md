# C1 sorted cursor pagination design lock

## Behavior

- Keep sorted record order as `field ASC|DESC NULLS LAST, id ASC` in both directions.
- Continue a non-null sort key with the field comparison for the requested direction, an `id > cursorId` tie-break in both directions, and an explicit branch that admits null sort keys after every non-null key.
- Continue a null sort key with `field IS NULL AND id > cursorId`. Missing fields and JSON null therefore remain visible and paginate after non-null values.
- Preserve `{id, sv: string}` tokens for unsorted and non-null sorted pages. Encode a null sort key as `{id, sv: null}`. An empty string remains a non-null value distinct from null. Continue accepting legacy string-valued structured tokens and reject malformed payloads.
- Project the sorted PostgreSQL expression as `cursor_sort_value` and encode the continuation from the matching raw boundary row. This preserves the database's JSON text for objects and arrays and avoids values changed by record mapping or system-field injection.
- Legacy tokens with `sv: ""` are inherently ambiguous: old writers used that value for both an actual empty string and a missing/null field. For sorted reads, look up the anchor by id within the same sheet and current filters. If that row exists and its projected SQL sort value is null, continue from the null boundary. Otherwise keep the legacy empty-string interpretation. This lookup runs only after the route's existing filter/sort authorization and adds no authorization path.
- A changed or deleted legacy empty-token anchor cannot reconstruct the historical boundary. A changed row is interpreted using its current sort state, while a deleted or filter-excluded row falls back to an empty string. Either case may retain the old repeat/skip behavior until a new cursor is issued.
- Keep field masking, selection authorization, filters, response shapes, and unsorted cursor output unchanged.

## Verification

- Add focused unit regressions for descending ties, null-before/after-boundary predicates, explicit null cursors, actual empty strings, legacy empty-token anchor disambiguation with matching filters, malformed tokens, and unsorted neighbors.
- Add route-level PostgreSQL regressions in the existing authz suite: both directions, equal keys across three pages, null/missing keys before and after boundaries, empty strings, structured objects/arrays, no repeats/skips, invalid cursors, legacy actual-empty/null anchors with collation-independent SQL expectations, and unsorted neighbors (including the route's ignored `sortDir` without `sortField`). Reuse the suite's existing pool only.
- Require the cursor, query service and record lock unit suites plus the records list authorization and masked export integration suites against PostgreSQL. A reversed ID comparator must fail both ordered walks.
