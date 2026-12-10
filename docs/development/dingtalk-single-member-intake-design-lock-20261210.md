# DingTalk single-member intake

A platform administrator selects one external member from the selected connection's sync preview. The server reads that connection's live visible directory before committing a change. Source and target must belong to the same application organisation and DingTalk enterprise. An eligible legacy record keeps its directory account ID. A linked, explicitly unbound or protected legacy identity requires separate reconciliation.

| Gate | Acceptance |
| --- | --- |
| Ownership | A stale selection, a different tenant or an ambiguous identity cannot move a member. |
| Write scope | Only the selected directory member, its required department mapping and its audit record may change. Repeating the command cannot duplicate the member. |
| Login | The existing admission and login-grant operations handle the new ordinary user. No account inherits access from a matching display name. |
| Administrator UI | Confirm the selected member in the selected connection and show the command result before offering the next step. |
| Staging pilot | Verify ordinary-account binding, membership and course visibility. The learner scans on their own device and opens a lesson. |
