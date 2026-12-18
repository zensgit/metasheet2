# Tenant-scoped pinyin for unrestricted native Person fields

`MULTITABLE_PERSON_TENANT_PINYIN_ENABLED` enables additional phonetic matches on an unrestricted native Person field only at the exact value `true`. The group-restricted directory uses its existing independent switch.

| Gate | Acceptance |
| --- | --- |
| Request and field | An ordinary signed session binds the sheet editor and explicit tenant. Verify a live registered session, active visible actor, actor membership, live sheet, and normal PATCH field write permission. A missing proof preserves the literal directory. |
| Candidate | Intersect the canonical unrestricted write set with active visible users holding active membership in the same tenant. In one read-only repeatable-read transaction, phonetic matching reads names from that intersection and hydration uses matching IDs. The existing write resolver caps its candidate scan at 10,000. A foreign namesake cannot be added through its name. |
| Search | Keep literal name/email matching, blank requires-query, exact import, ordering by name then ID, and the page ceiling. Filter phonetic names before truncating and count the extra matching row for hasMore. |
| Verification | Use synthetic users, ordinary signed sessions and migrated PostgreSQL for same-name cross-tenant, membership, field, import, late match, and pagination cases. Remove the candidate tenant check to confirm the isolation test fails. |
