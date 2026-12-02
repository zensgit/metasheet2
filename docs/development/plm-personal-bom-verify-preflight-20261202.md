# Personal BOM verify preflight (2026-12-02)

Follow-up to the Yuantus/MetaSheet BOM write-grant pairing accepted on 2026-11-27. Draft only. This note lives on the follow-up branch. It is not a commit on `#6425`.

## Done

MetaSheet `scripts/verification/plm-personal-bom-paired/verify.py` required `src/yuantus/meta_engine/models/meta_bom_eco_intent_audit.py`. That assumption is wrong for the accepted native contract.

Evidence, read from `zensgit/yuantus-plm` and not modified:

- Human acceptance is Draft `#449` (`cursor/plm-bom-write-integration-859f`), accepted 2026-11-27 15:20 Singapore. Docs head `dfcc24055a8a7b4868503878e2c86a40d443a2f9`. Verified product head `8c0ef62eddb8705eca225fb28f345056ab79095c`. The paired MetaSheet checkout was `139c5f53b9680bc5fb7d46f24c752a5d1b0cd9bb`.
- At product head `8c0ef62ed`, `src/yuantus/meta_engine/models/` has `plm_bom_eco_intent_receipt.py` and does not have `meta_bom_eco_intent_audit.py` (contents API 404; directory listing has no such entry).
- Yuantus `scripts/verification/plm_personal_bom_paired/verify.py` at that head asserts the receipt file, not the audit module. Its `native_server.py` counts `AuditLog` rows with `method == 'ECO-INTENT'` on the tenant, identity, and global stores, and checks `(user_id, tenant_id, org_id) == (42, 'default', 'fixture-org')`.
- Yuantus `test_plm_bom_eco_intent_personal.py` states the same fact: tenant provisioning excludes `audit_logs`, the ECO still commits, and the governance row lands on the global store with `user_id == 42`. RBAC `900` is `ECO.created_by_id`, not a column of that audit row.

This branch therefore:

- Requires and fingerprints `plm_bom_eco_intent_receipt.py`.
- Stops importing `MetaBomEcoIntentAudit`.
- Reports `domain_audits` from `AuditLog` method `ECO-INTENT`, with the same authority tuple as the accepted runner.
- Leaves `domain_audits == 1`, `exact_audit_authority`, quantity, ECO count, receipt count, line audits, grant purpose `bom_write`, and the personal verify/revoke routes in place.
- Does not proxy to or widen `/auth/plm-approval-grants`. The contract remains `purpose=bom_write`, `POST /api/v1/plm-bom-write-grant/verify`, `DELETE /api/v1/plm-bom-write-grant/grant`.

Parent that must stay the head of `#6425` (`cursor/plm-upgrade-chain-metasheet-316e`): `139c5f53b9680bc5fb7d46f24c752a5d1b0cd9bb`. `#6425` base remains `codex/plm-visual-consumer-20261015` at `a5977db1c2afb0106d87e60fe066cd4a3427dc4c`.

Implementation commit, parent `139c5f53b9680bc5fb7d46f24c752a5d1b0cd9bb`: `13245dc134f10d4ccee5d4fb15ccfd0bd1ad653c`. This sentence is a later commit on the same branch. The pull request head is that later commit, not `139c5f53`.

## Undone

- The full paired HTTP chain was not run. This environment did not clone `zensgit/yuantus-plm` and did not start PostgreSQL, Node, tsx, or Chromium for `verify.py`.
- MetaSheet `verify.py` still has no `--native-postgres` switch. The accepted run used the Yuantus runner with `--native-postgres`. This slice does not add that switch and does not claim the PostgreSQL lane.
- `ECO.created_by_id == 900` is not rechecked here. The old harness read `rbac_actor_id` on a model the accepted tree does not ship.
- `domain_audit_locations` is reported and not asserted, matching the accepted Yuantus `verify.py`.
- `native_server.py` still watches the SQL text `meta_bom_eco_intent_audits`. The `routed` set is still unused. The accepted Yuantus runner does the same.
- Historical fingerprints in `docs/development/plm-personal-bom-paired-http-verification-20261017.json` and `docs/development/plm-personal-bom-browser-verification-20261017.json` still name the old module. They record the 2026-10-17 run and were not rewritten.
- Yuantus caveats stay on the Yuantus Draft: schema setup is `create_all`, not full Alembic, and `test_live_app_owns_the_eco_intent_post_route` was still failing there on 2026-11-27. This agent did not change `zensgit/yuantus-plm`.

## Pending acceptance

- A real run of this MetaSheet `verify.py` against native product `8c0ef62ed` (and, separately, whatever Yuantus runner still owns the PostgreSQL lane).
- Reviewer acceptance of reading domain authority from `AuditLog.user_id` rather than a removed `rbac_actor_id` column.
- No merge, deploy, production enablement, or release. Green CI is not merge authorization. `#6425` stays open and Draft.

## Commands and counts

Pre-fix, on parent `139c5f53b9680bc5fb7d46f24c752a5d1b0cd9bb`, before the harness edit:

```sh
python3 scripts/verification/plm-personal-bom-paired/test_native_contract_preflight.py -v
```

`Ran 4 tests in 0.124s`. `FAILED (failures=4)`. Passed 0, failed 4, skipped 0. The accepted-tree case stopped at `verify.py` line 14:

```text
assert (native_checkout/'src/yuantus/meta_engine/models/meta_bom_eco_intent_audit.py').is_file()
AssertionError
```

The native-server assertion in that first run also rejected the substring `meta_bom_eco_intent_audit`. That was broader than the contract: the accepted runner still mentions the unused table `meta_bom_eco_intent_audits`. The assertion was narrowed to the module filename and the `MetaBomEcoIntentAudit` class. The pre-fix suite was not re-run after that test-only edit. The line 14 failure above is from the first run.

Post-fix:

```sh
python3 -m py_compile scripts/verification/plm-personal-bom-paired/verify.py \
  scripts/verification/plm-personal-bom-paired/native_server.py \
  scripts/verification/plm-personal-bom-paired/test_native_contract_preflight.py
python3 scripts/verification/plm-personal-bom-paired/test_native_contract_preflight.py -v
```

`py_compile` exited 0. Unittest: `Ran 4 tests in 0.103s`, `OK`. Passed 4, failed 0, skipped 0. The passing preflight test still forces `initdb` to exit 2, so it does not count as a paired HTTP pass.

No `pnpm` unit or integration suite was run. This diff does not change TypeScript, routes, or migrations.

## Remaining risks

- A later native change can still make the full HTTP chain fail. These four tests only cover the file preflight, the audit-log read in the harness source, and the README sentence.
- Dropping `rbac_actor_id` is a real change of what `exact_audit_authority` means. It matches the accepted runner. It does not add a new check on `ECO.created_by_id`.
- The 2026-10-17 evidence files still describe the old module. Quoting them as the 2026-11-27 contract would be wrong.
