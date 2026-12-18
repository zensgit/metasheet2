# Approval comment mention search

Baseline `696fd676e2`. The approval detail comment composer searches the current instance's participant directory by Chinese name, full pinyin, or initials. This implements the comment entry of batch 3 of the directory rollout. The shared matcher and pinned dictionary are identical to the learning-center and approval participant stack at `eb343e7c6c` so the slice can also be applied to main independently.

| Gate | Contract |
| --- | --- |
| Activation | Only `APPROVAL_COMMENT_MENTION_PINYIN_ENABLED=true` activates this entry. Off retains the original response, query, roster-only UI and request count. The enabled response to an empty search term advertises the capability. |
| Authorization | Preserve approvals read RBAC, PLM rejection, instance readability, and the candidate union (requester, assigned users/roles, actors, CC; exclude source queues). Read only active, visible users. Enabled admission and enumeration share one read-only repeatable-read snapshot. When the existing organization pin applies, restrict eligible participants to active members of the instance organization. |
| Search | Preserve SQL name/email matching. Enabled search also accepts an exact case-insensitive candidate ID, and resolves equal names by ID in display order. For phonetic terms scan authorized names in bounded batches and stop after matching the requested limit. Keep each namesake's ID, use current directory values, and return only existing candidate fields. |
| Composer | Use debounced server search for nonempty mention terms. A bare @ uses the already-fetched roster. A response from an earlier query or instance cannot populate the new query. Keep values-free fallback labels and the existing selected-ID token format. |
| Evidence | Exercise the actual PostgreSQL HTTP endpoint, the mounted approval composer, and the existing authorization and flag suites. Cover results beyond an initial page and scan batch, inactive/foreign namesakes, permission loss, raw-ID fallback, and off-state behavior. |

## Local verification

| Gate | Result |
| --- | --- |
| PostgreSQL | 93 tests passed across the approval comments and instance readability suites on a freshly migrated synthetic database. Includes a concurrent seat transfer between admission and enumeration. |
| Web and backend unit | 168 tests passed across seven web suites, including the shared composer and identity census. Both backend visibility unit tests passed. Existing approval guard and required web gate include the panel and client specs. |
| Mutations | Removing the organization filter, ending at batch one, accepting read-committed snapshots, and removing ID lookup each failed the corresponding test. |
| Contracts and builds | Backend TypeScript and production web builds passed. OpenAPI build/guard passed. All 97 flag-manifest tests passed. |
| Chromium | Mounted the approval comment panel with real Express and PostgreSQL using a synthetic viewer with approval-read permission. Typing initials surfaced the Chinese name. Choosing it and sending the comment returned HTTP 201 with the intended ID. Local screenshot under `artifacts/approval-comment-mention-pinyin/`. |
