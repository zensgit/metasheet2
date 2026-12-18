# C1 sorted cursor pagination design lock

## Behavior

- Keep sorted record order as `field ASC|DESC NULLS LAST, id ASC` in both directions.
- Continue a non-null sort key with the field comparison for the requested direction, an `id > cursorId` tie-break in both directions, and an explicit branch that admits null sort keys after every non-null key.
- Continue a null sort key with `field IS NULL AND id > cursorId`. Missing fields and JSON null therefore remain visible and paginate after non-null values.
- Keep the two-argument `encodeRecordCursor` byte-for-byte unchanged, including unsorted output. Issue every new sorted continuation as `{id, sv, v: 2}`, preserving the existing `id` and `sv` value formats (`sv: null` for a null key and `sv: ""` for an actual empty string). Continue accepting legacy tokens without `v`. Reject every `v` value other than numeric `2`. Public `decodeRecordCursor` still returns only `{id, sortValue}`.
- Project the sorted PostgreSQL expression as `cursor_sort_value` and encode the continuation from the matching raw boundary row. This preserves the database's JSON text for objects and arrays and avoids values changed by record mapping or system-field injection. A `v: 2` sorted cursor retains its own boundary even after the anchor changes. Never look up that anchor.
- For a legacy sorted token without `v` whose `sv` is a string, look up the anchor by id within the same sheet and current filters, after the route's existing filter/sort authorization. Select both the original JSON value and its projected SQL sort text. Only for an object or array whose legacy `String(value)` exactly equals the token's `sv`, restore the SQL sort text. If that coercion throws (including because of an own `toString`), keep the token value. Scalars, missing/filter-excluded anchors, and mismatches never overwrite the token value.
- Preserve legacy empty-value compatibility. When an empty legacy token's anchor has a null SQL sort value and no object/array recovery applies, continue from the null boundary. An actual empty string remains non-null. This lookup adds no authorization path.
- A changed or deleted legacy anchor cannot reconstruct the historical boundary. Legacy `String` is lossy (distinct objects can both stringify as `[object Object]`), so even an exact match can recover only the current SQL text. All mismatches and missing anchors retain the token's original value. Either case may retain the old repeat/skip behavior until a new `v: 2` cursor is issued.
- Keep field masking, selection authorization, filters, response shapes, and unsorted cursor output unchanged.

## Verification

- Add focused unit regressions for descending ties, null-before/after-boundary predicates, explicit null cursors, actual empty strings, legacy empty-token anchor disambiguation with matching filters, legacy object/array exact-match recovery (including coercion exceptions and mismatches), self-contained `v: 2` cursors, malformed tokens and invalid versions, and unsorted neighbors.
- Add route-level PostgreSQL regressions in the existing authz suite: both directions, equal keys across three pages, null/missing keys before and after boundaries, empty strings, structured objects/arrays, no repeats/skips, invalid cursors, legacy object/array and actual-empty/null anchors with collation-independent SQL expectations, and unsorted neighbors (including the route's ignored `sortDir` without `sortField`). Reuse the suite's existing pool only.
- Require the cursor, query service and record lock unit suites plus the records list authorization and masked export integration suites against PostgreSQL. A reversed ID comparator must fail both ordered walks.
