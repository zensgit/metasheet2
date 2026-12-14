# DingTalk single-member intake

A platform administrator selects one external member from the selected connection's sync preview. The server reads that connection's live visible directory before committing a change. Source and target must belong to the same application organisation and DingTalk enterprise. An eligible legacy record keeps its directory account ID. A linked, explicitly unbound or protected legacy identity requires separate reconciliation. An ownership review recorded by directory sync protects its matching source row through and after confirmation. The preview shows same-organization historical candidates separately from the records that a batch sync would create.

| Gate | Acceptance |
| --- | --- |
| Ownership | A stale selection, a different tenant or an ambiguous identity cannot move a member. |
| Write scope | Only the selected directory member, its required department mapping and its audit record may change. Repeating the command cannot duplicate the member. |
| Login | The administrator binds an existing account or creates an ordinary user, then explicitly grants sign-in. Directory-selected web sign-in requires a valid personal grant through token issuance. |
| Administrator UI | Show the selected member’s department, binding status and verified local account before confirmation. Open the exact directory account returned by a new or repeated intake. |
| Staging pilot | Verify ordinary-account binding, membership and course visibility. The learner scans on their own device and opens a lesson. |
