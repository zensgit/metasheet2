# Task C3 design lock — 2026-12-18

This change covers ordinary `POST /api/tasks` creation after an uncertain response. Record-dispatch `source` / `dispatchKey` behavior is unchanged.

- `createKey` is optional, uses the existing bounded task key shape (`[A-Za-z0-9_-]{8,64}`, which includes canonical UUIDs), and is rejected as `422 INVALID_CREATE_KEY` when malformed, null, or combined with `source` or `dispatchKey`.
- Within the existing org structure transaction/lock, `(org_id, created_by, create_key)` has a database unique guarantee on task rows, including soft-deleted rows. Replay remains behind the route's authenticated `tasks:write` gate and rechecks assignee org membership/task access.
- The stored SHA-256 fingerprint covers normalized title, set of assignees, completion mode, normalized date/time/zone fields and derived due instant, and reminder intent (default, none, or normalized instant). Equivalent normalized inputs replay. Raw formatting alone does not create a new intent.
- A live row with the same key and fingerprint returns its current id/version without another task, event, count signal, or notification. A fingerprint mismatch or soft-deleted row returns only `409 CREATE_KEY_CONFLICT`. Omitting the key, or using a fresh key, still creates an independent task even with identical values.
- Both create forms generate keys with the repo's secure UUID helper. A key survives every non-OK result, including network failures, 408/429, 5xx, permission errors, conflicts, and malformed success responses. It resets only on success, cancellation, edited payload, identity/org change, or list/view switch. Known `retryTaskId` continues directly to list add without recreation. Existing identity, generation, and page tokens reject stale UI responses.
- A successful keyed response requires a nonblank ID and a positive integer version. Existing keyless callers retain their response contract. Retry keys are local to the active form and are never persisted to browser storage.

## Acceptance

- Apply, roll back and reapply the Kysely migration in a fresh PostgreSQL database. Verify the scoped unique index, two concurrent blocked requests, deletion, creator and organization boundaries, access revocation and restoration, and a commit-time failure followed by recovery. Check stored events, the notification outbox and count signals.
- Keep the OpenAPI schema, generated outputs, runtime errors and keyless calls consistent. Run both create forms against the real server in Chromium, Firefox and WebKit. Lose the response after commit, retry the same intent, verify one stored task, and allow an intentional second task with the same title.
