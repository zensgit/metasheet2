# My to-dos · Controlled approval decisions

A user can decide a simple personal approval without leaving My to-dos. The existing approval detail stays available for every item. The approval service remains the sole owner of the decision and its effects.

| Gate | Acceptance |
| --- | --- |
| B4.1 Discover | Offer a user-initiated review only for a navigable, actionable platform template approval. Never fetch details in bulk. A dedicated read checks live access and returns the current decision context or directs the user to details. No writes on preview or cancellation. |
| B4.2 Eligibility | Allow only ordinary published platform templates and the current user's single active personal approval seat in the authenticated organization. Require active membership and approval read and act grants. Exclude external and business-bound items, cancellations, handlers, parallel and multi-person decisions, queue or role seats, added signers and nodes requiring additional fields or files. Ambiguous or unsupported cases stay in details. |
| B4.3 Commit | A dedicated submit accepts only approve or reject, an optional comment and the expected instance version, published definition, node, entry epoch and assignment. Recheck eligibility and binding under the approval transaction lock before either decision. Deny withdrawn access and reject changed versions, seats or rounds without a write. Reject invalid input. Preserve existing action routes and effects. No automatic resubmission. |
| B4.4 Interaction | Show the current title, explicit choice and comment requirement. Follow never, reject_only and always. Rejecting ends the request and requires an explicit warning and confirmation. Cancel or changing the session retires the preview. Refresh after completion, conflict or an uncertain outcome. Never publish a stale response into the next session. |
| B4.5 Proof | Cover the eligibility and comment matrix, invalid actions, a second organization, permission loss, stale version and re-entry, a concurrent decision and single-write behavior. Verify with isolated PostgreSQL, focused web tests and Chromium, Firefox and WebKit. Retain the detail link for older services. |

No new grants, feature switches, migration, external service calls or deployment. The inbox never sends the optional condition to an old generic action endpoint.
