# My to-dos · Process steps

A pending process step belongs to its assigned handler. The personal inbox groups it under 办理 (Process steps). Opening a step uses the existing approval detail. Submission, version checks, required opinions and fields remain there. This slice introduces no write path or permission.

| Gate | Acceptance |
| --- | --- |
| B3.1 Visibility | The handler source requires approvals:read, a verified session organization, an active user and current membership. Only platform instances in that organization with an active user or currently held role seat on the current published handler node qualify. Exclude queue seats, missing instance organizations, inactive seats, mixed entry epochs and closed instances. |
| B3.2 Counts | Share one eligibility predicate across list and count. Count each instance once even when multiple seats match. Preserve the approval source, its badge and approval-only realtime payload. A failed source remains distinguishable from zero. |
| B3.3 Lifecycle | Re-read after transfer, withdrawal, submission, return and re-entry. An individual submission removes that viewer's pending work. Finishing an any-mode step removes it for the remaining handlers. Confirm with real database requests and a second user. |
| B3.4 Navigation | Distinguish approval, process step and task in both languages. Use the existing detail link and keep quick task actions task-only. On regaining focus refresh stale rows. |
| B3.5 Integration | Validate the work center's separate count, filter and return path on the companion branch based on the work center draft. Test absence on older services and partial failures. Verify all three engines against synthetic users before joint acceptance. |
