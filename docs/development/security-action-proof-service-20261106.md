# Security actions: one-time action proofs

Date: 2026-11-06

## Scope

The proof service uses the following components.

- `packages/core-backend/src/db/migrations/zzzz20261106120000_create_security_action_challenges.ts` —
  the `security_action_challenges` table: one row per credential verification attempt for a security
  action.
- `packages/core-backend/src/auth/security-action-proof.ts` — issuance and consumption of a one-time
  proof, the session context the bindings come from, and the request schema of the route.
- `packages/core-backend/src/routes/security-actions.ts` — `POST /api/auth/security-actions/verify` and
  `GET /api/auth/security-actions/target`, mounted only when `SECURITY_ACTION_PROOF_ENABLED` is exactly
  `'true'`.
- `packages/core-backend/src/auth/security-action-target-view.ts` reads the directory account for
  the confirmation page.

Two purposes are available, in strict multi-organization mode only: `external_identity_bind` and
`login_grant_enable`. With them the person concerned confirms that an administrator gives their account a
way to sign in: a link with a directory account, or the permission to sign in with the identity that is
stored for them. The administrator sends the proof with the change
(`packages/core-backend/src/auth/login-identity-confirmation.ts`):

| Change | Where the proof is sent |
| --- | --- |
| `POST /api/admin/directory/accounts/:accountId/bind` | `proof` |
| `POST /api/admin/directory/accounts/batch-bind` | `proof` of each entry of `bindings` |
| `PATCH /api/admin/users/:userId/dingtalk-grant` | `proof` |
| `POST /api/admin/users/dingtalk-grants/bulk` | `proofs`, an object of proofs by user id |

Without a proof, and with one that does not hold, these changes are refused with
`409 LOGIN_IDENTITY_CONFIRMATION_REQUIRED` and nothing is written; the answer does not say whether a
proof was missing or what is wrong with it. The other two purposes are not available.

`POST /api/admin/directory/integrations/:integrationId/member-batch` takes no proof. In strict mode its
`grant` action is not supported: every member whose permission is off is answered `skipped`, with a message
that the account's owner has to confirm, and nothing is written. The permission is given through
`POST /api/admin/users/dingtalk-grants/bulk` with `proofs`.

Only `dingtalk-grants/bulk` limits the number of proofs (50, `400 CONFIRMATION_BATCH_TOO_LARGE`) and takes
effect for all of its users or for none. `batch-bind` commits each entry of `bindings` on its own: an entry
that is refused leaves the others in effect, and the request has no limit on proofs.

A connection is in use while its `status` is `active`; whether it synchronizes makes no difference. No proof
is made for a connection that is not in use, none is consumed, and no link is written with it. A proof made
before the connection was switched off is refused meanwhile and stays `issued`: once the connection is
active again it can be used, if it has not expired and its target is unchanged. Outside strict
multi-organization mode every verify request is refused before any data is read, the table receives no
row, and no change asks for a proof.

## Invariants

1. **Unavailable purposes.** `POST /api/auth/security-actions/verify` refuses an unavailable purpose,
   and outside strict multi-organization mode every purpose, with `403
   SECURITY_ACTION_PURPOSE_UNAVAILABLE` before the route handler or the service issues any statement,
   compares no password and writes no audit row. The global session gate in front of the route is not
   part of this statement count.
2. **Switch.** Unless `SECURITY_ACTION_PROOF_ENABLED` is exactly `'true'`, the router factory returns
   `null` and nothing is mounted, and every service entry point refuses with
   `503 SECURITY_ACTION_PROOF_UNAVAILABLE` before any statement. The route and the service read the
   same predicate; it neither trims nor folds case. Before authentication the route gives no answer
   of its own: a request without a session context receives the same answer whether or not the route
   is mounted, whatever its body.
3. **Table boundary.** The table name appears in the migration and the service module only (the
   migration runner's help text names the migration file, and with it the table, without reading it);
   outside the service module only `login-identity-confirmation.ts` consumes a proof; the route module
   is imported by `index.ts` only, inside the condition on the router factory's result, which mounts the
   router and its error handler for the same prefix and nothing else.
4. **No proof without a verification.** An issued row is written only in the second transaction,
   after the password compared equal and every input of the first read is unchanged. Session age,
   token issue time, last login and token refresh never stand in for a verification.
5. **Bindings.** A proof is bound to the user, the session, the authenticated organization, the
   purpose, the connection, the target kind and witness, the access generation, a credential witness,
   a privilege witness and the policy revision, optionally to a client binding digest. Binding inputs
   come only from a context built by `readAuthenticatedSessionContext` and from server-side reads. A
   proof its owner handed over is consumed for the session it was made in, which has to be live still,
   and for the organization of the target; one bound to a client binding digest cannot be handed over.
   The target of the two available purposes is a directory account: its witness covers the account, the
   enterprise, the provider and the two identifiers a link stores.
6. **Single use.** A proof is consumed at most once, and only in the same transaction as the caller's
   action; if the action rolls back the proof stays issued and may be retried within its lifetime. At
   most one issued row exists per user, session and purpose; a new issuance supersedes the earlier one.
7. **Lifetime.** 300 seconds, computed by the database at insert time; consumption compares against the
   database clock. A CHECK bounds `expires_at` to at most 300 seconds after `created_at`, and the
   trigger refuses a `created_at` in the future.
8. **Failure limit.** Five rejected credentials per user within fifteen minutes refuse further attempts
   with `429 SECURITY_ACTION_RATE_LIMITED` before any password comparison; the count is per user across
   sessions and purposes, re-checked under the per-user lock, and only rejected credentials count.
9. **Fail closed.** Any read failure, missing shape, lock timeout or serialization failure refuses with
   `503 SECURITY_ACTION_UNAVAILABLE` and writes nothing; during consumption it is raised to the caller,
   whose transaction must roll back.
10. **Secret once.** The proof's secret appears only in the `200` response body; the table stores a
    domain-separated SHA-256 of it. No answer the route gives echoes a password, and the route and
    the service never log or audit one.
11. **Lock order.** The user row is always the first row lock. Issuance holds one session advisory lock
    (`security-action-sid:` plus the authenticated session) and one active `security_action_session_flight`
    row on one connection across both issuance transactions and the password comparison. That session
    lock is not the per-user accounting lock and is not a lock on `user_sessions`. Inside the second
    transaction, issuance takes the per-user advisory lock, then the user row (`FOR KEY SHARE`), before
    any proof row. Consumption runs inside the caller's transaction after the caller took the user row
    through `lockUsersForAccessGraphWrite` and any other row it needs; it re-enters the user row, then
    takes the session row (`FOR SHARE`) and the proof row (`FOR UPDATE`). The rows a confirmed change
    writes (link, identity, permission) are locked between the user row and the session row. No path
    waits for the user row while holding a session or proof row. Consumption does not take the session
    flight latch.
12. **Isolation.** Both issuance transactions pin `READ COMMITTED` as their first statement; consumption
    refuses a caller transaction that is not read committed before taking any lock.
13. **Transitions.** Rows are admitted only as `issued` or `failed`; the only transitions are
    `issued -> consumed` and `issued -> superseded`; any other column change is refused by the trigger
    with SQLSTATE 55000. Deletion is not intercepted.
14. **Migration hygiene.** The migration reads the lock and statement timeouts, bounds them for its own
    statements and restores the values it read; it creates the table without `IF NOT EXISTS`; its
    `down()` refuses while the table holds a row and then changes nothing.
15. **Browser side.** The route takes the session from `Authorization: Bearer` only and returns the
    proof in the response body only. If a cookie-carried session is ever introduced, this route must
    gain CSRF protection in the same change.

The account gate decides whether the session is usable (`401 SECURITY_ACTION_SESSION_REQUIRED`); whether
the local password is an eligible method is decided separately (`403 SECURITY_ACTION_METHOD_UNAVAILABLE`
with `details.nextStep`). Consumption applies the same two checks and reports either as a stale proof.

A local password is an eligible method only when its owner set the current one themselves, by the change
that is asked for at the next sign-in after a password was given to them: the row in
`user_local_credential_establishments` for the current version of the password. A password that somebody
else chose is known to them, and one that was changed in another way has no such record. An account
without one gets `403 SECURITY_ACTION_METHOD_UNAVAILABLE` with the next step
`admin_assisted_local_credential`.

The privilege witness is compared at consumption time. What each purpose depends on, and why the two
available ones need neither serialization of the authorization inputs nor a binding to the browser, is in
`security-action-privilege-classification-20261106.md`.

## Route contract

`POST /api/auth/security-actions/verify`, behind the global session gate and the password-change gate.
Request (closed schema): `purpose`, `connectionId` (uuid), `directoryAccountId` (uuid; required for
`external_identity_bind` and `login_grant_enable`, refused for the other two), `targetIdentityId` (uuid;
required for the other two, refused for these), `expectedBindingRevision` (non-negative
integer; present exactly when `targetIdentityId` is), `method` (`local_password` only), `password`
(1–1024 characters, not trimmed), optional `clientBindingDigest` (64 lowercase hex). Unknown keys are
reported under the fixed field name `_unknown`; `details.fields` names schema fields or that fixed
entry only. The error handler mounted after the router for the same prefix answers only a request
for which a session context can be built: a body that cannot be parsed, or that is outside the
accepted size or encoding, with `422` and `fields: ["_unknown"]`; any other failure raised before the
handler ran with `503`. Both answers carry the same headers as every other refusal, echo nothing
from the request and log nothing. For a request without a session context the error handler passes
the failure on untouched, so before authentication the route has no answer of its own and the
request is answered as it would be if the route were not mounted, whatever the switch. A failure
inside the handler before it could answer is also answered with `503`.

Every response carries `Cache-Control: no-store`. Success: `200` with `proof`, `purpose`, `connectionId`,
`method`, `assurance`, `expiresAt`, `ttlSeconds`. Refusals: `401 SECURITY_ACTION_SESSION_REQUIRED`;
`403` `SECURITY_ACTION_PURPOSE_UNAVAILABLE`, `SECURITY_ACTION_METHOD_UNAVAILABLE` (`nextStep`),
`SECURITY_ACTION_HIGH_PRIVILEGE_SELF_SERVICE_DENIED`, `SECURITY_ACTION_ASSURANCE_INSUFFICIENT`,
`SECURITY_ACTION_CONNECTION_NOT_PERMITTED`, `SECURITY_ACTION_CREDENTIAL_REJECTED` (`nextStep`);
`409` `SECURITY_ACTION_ORG_CONTEXT_REQUIRED`, `SECURITY_ACTION_TARGET_CONFLICT`,
`SECURITY_ACTION_STATE_CHANGED`; `422 SECURITY_ACTION_INVALID_REQUEST` (`fields`);
`429 SECURITY_ACTION_RATE_LIMITED` (`retryAfter`, `nextStep`, and a `Retry-After` header);
`503 SECURITY_ACTION_UNAVAILABLE` / `SECURITY_ACTION_PROOF_UNAVAILABLE`. `details` holds closed-set
values only. The route is documented in `packages/openapi/src/paths/auth.yml`.

`GET /api/auth/security-actions/target` uses the same session and feature gates. It takes
`purpose`, `connectionId` and `directoryAccountId` as query parameters. A successful response contains
the account's `name`, `departments` and `enterprise`. The route reads membership, source eligibility
and display fields in one read-only snapshot. Only active departments on the same connection appear.

What is shown: a member of the organization of the session sees, of a connection that is in force there, an account
linked to them or to nobody (`external_identity_bind`), or only one linked to them (`login_grant_enable`). An absent,
inactive, foreign or already claimed account returns `404 SECURITY_ACTION_CONNECTION_NOT_PERMITTED`, one answer for all
of them. This also applies when the connection is inactive, or when a request for `login_grant_enable` names an account
not linked to the caller.
The other errors are `401 SECURITY_ACTION_SESSION_REQUIRED`, `403 SECURITY_ACTION_PURPOSE_UNAVAILABLE`,
`409 SECURITY_ACTION_ORG_CONTEXT_REQUIRED`, `422 SECURITY_ACTION_INVALID_REQUEST` (`fields`),
`429 SECURITY_ACTION_RATE_LIMITED` (`retryAfter` and a `Retry-After` header) and
`503 SECURITY_ACTION_UNAVAILABLE`. Each server process counts up to ten reads per person per fifteen
minutes in memory, including refused reads. These reads neither write to the database nor use up
password verification attempts. Only `verify` can issue a proof.

### Administrator switches

In strict mode, the single and bulk switches require an acting organization. A platform
administrator can still switch a permission for a confirmed account holder in another
organization. Switching one on takes the account holder's proof, also for an account that
waits for activation, which has no password of its own to give one with: these switches
write no permission without a proof. Switching one off takes no proof.

An account that a directory admits waits for activation and gets no permission. Its owner
gets it by activating the account with a DingTalk sign-in. An administrator who activates
it, with a temporary password, without one or by naming `sso`, writes none: a request that
asks for the permission is refused with `409 LOGIN_IDENTITY_CONFIRMATION_REQUIRED` and
activates nothing; without it the account is activated. Only local roster members have a directory snapshot in the response. For other accounts the single switch acknowledges
the user, administrator, provider and resulting grant. Bulk changes stay atomic.

The optional `proofs` field on a bulk enable is an object keyed by selected user id. A
malformed object, a proof for an unselected user or an invalid proof is refused with
`LOGIN_IDENTITY_CONFIRMATION_REQUIRED`, including when no proof is needed. In strict mode one
request brings at most 50 proofs (`400 CONFIRMATION_BATCH_TOO_LARGE`), because each is checked
on its own while the whole batch is held in one transaction.

## Operations

Default off. Apply the migration and confirm it with `migrate.js --confirm
zzzz20261106120000_create_security_action_challenges` before the switch is turned on; deploying and
turning the switch on are separate decisions. Rollback: turn the switch off and restart; `down()` only
after the image rollback and only on an empty table. The switch is registered in
`scripts/ops/global-history-flag-manifest.mjs`, and the readiness report of strict multi-organization mode
shows its state.

While the switch is off, strict multi-organization mode refuses these changes for every existing account.
There is no other way to give an existing account a link or the permission: an unlink removes the
identity and, when no other link keeps it, the membership of the organization, and signed-in people
cannot link themselves in this mode. So do not unlink somebody to link them again; keep the link and let
the person confirm once the switch is on. New accounts are not affected.

A departure can leave a row that refuses the stored identity of somebody who is back. In this mode an
administrator cannot remove that row (`compensate-orphan-deny`), because the identity would sign in again
without it; the person confirms the permission instead, which switches the same row on.

Whoever holds a session of a person can use up the five attempts of a quarter of an hour and so keep
that person from verifying for that time; ending the sessions of the account ends this.

## Tests and wiring

- `tests/unit/security-action-proof.test.ts`: tokens, session context, request schema, refusals that
  need no data, both transactions, error mapping, audit, consumption decisions and statement pins.
- `tests/unit/security-action-verify-route.test.ts`: status and detail mapping, no-store, no echo of the
  password, organization from the session only, position behind the gates, the error handler's
  answers for a request with a session context (unparseable or oversized body, any other upstream
  failure, a response already sent), the same failures passed on untouched for a request without one,
  and the handler's last-resort `503`. Before authentication the switch is not observable: in the
  production order of correlation id, global parsers, session gate and application error handler, an
  unauthenticated request with a body that cannot be parsed, a well-formed body or an empty body gets
  the same status, body bytes and headers (everything but `date`) with the switch on and off; other
  routes on the auth prefix and outside it answer exactly as without the route, anonymously and with a
  session.
- `tests/integration/identity-credential-change-confirmation.db.test.ts`: the changes that need a proof,
  administrator actions, the account holder's preview and uniform treatment of unavailable accounts.
- `tests/unit/security-action-proof-inert.test.ts`: with the switch on and the production registry and
  binding, outside strict multi-organization mode, the route and the service refuse every purpose with `403`
  before the classifier is read and before any statement, with nothing issued, consumed, superseded
  or audited (counted from the route handler and the service onward; the session gate is a stub
  outside the count); table, importer and mount boundaries; the global body parsers, application
  settings and pipeline order in `index.ts` as they are, and no parser in the route module; CI wiring;
  OpenAPI source.
- `tests/unit/security-action-proof-flag.test.ts`, `tests/unit/security-action-challenges-migration.test.ts`.
- `tests/integration/security-action-proof.db.test.ts` against real Postgres: catalog; for every CHECK
  a case whose input the trigger admits and that only that CHECK can refuse (23514, by name; a CHECK on
  a nullable column also requires the value to be present, because a CHECK whose expression is NULL is
  satisfied); the status CHECK with the trigger disabled inside a savepoint; for every trigger rule a case
  that satisfies every CHECK (55000, by message); the foreign key (23503) and the partial unique index
  (23505) by name; each refusal under its own savepoint with every row re-read unchanged afterwards;
  positive controls for each legal row, both legal transitions and the boundaries. These properties are
  established by the run of this file in the approval real-database job.
