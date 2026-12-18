# Native Person search on writable, group-restricted fields

Scope is the native Person picker and its existing directory endpoint. With `MULTITABLE_PERSON_DIRECTORY_PINYIN_ENABLED` set to the exact literal `true`, an authenticated editor can find an assignable Chinese name by full pinyin or initials. Unrestricted Person fields, share candidates, mentions, and import resolution retain their existing search behavior.

| Gate | Acceptance |
| --- | --- |
| Field authority | Only live sheets with edit access and an explicitly group-restricted, visible, writable Person field qualify. Apply the normal record PATCH field permission derivation to the resolved actor. Missing permission schema or an unsuccessful permission read leaves only legacy literal matches. |
| Candidate authority | Use the canonical Person write resolver for the configured groups. Match only names within the resulting active, eligible set. Validate stored IDs through the normal write service. |
| Search and bounds | Keep PostgreSQL literal name/email matching and escaping. Add full pinyin or initials of assignable names for supported nonempty substring searches. Match before limiting and keep database name (nulls last) and ID ordering, the page ceiling, and the existing response markers. Exact imports, blank searches, unsupported terms and the disabled flag keep their current behavior. |
| Picker | Invalidate outstanding requests on query, field, sheet, close, reopen, and unmount. Only the current request may change the rows, selection summaries, or feedback. Submit the selected canonical IDs. |
| Verification | Exercise the real migrated PostgreSQL resolver and write path with synthetic members, route permission and response contracts, the picker races, and the flag manifest. |
