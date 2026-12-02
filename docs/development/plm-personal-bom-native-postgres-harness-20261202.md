# Personal BOM native-postgres harness (2026-12-02)

Draft follow-up to Draft #7033. This note lives on `cursor/plm-bom-native-postgres-harness-aad7` only. It is not a commit on #7033 (`cursor/plm-bom-verify-receipt-preflight-0629`) or #6425 (`cursor/plm-upgrade-chain-metasheet-316e`).

## SHAs

- #6425 branch `cursor/plm-upgrade-chain-metasheet-316e` must stay `139c5f53b9680bc5fb7d46f24c752a5d1b0cd9bb`. This branch does not update that ref.
- #7033 branch `cursor/plm-bom-verify-receipt-preflight-0629` must stay `cdfcb27feea7494620b2e90a755f1a60efc4c21b`. This branch starts there and does not update that ref.
- Accepted Yuantus product `8c0ef62eddb8705eca225fb28f345056ab79095c`. The docs head cited by #7033 is `dfcc24055a8a7b4868503878e2c86a40d443a2f9`. This agent did not change `zensgit/yuantus-plm`.
- Implementation commit, parent `cdfcb27feea7494620b2e90a755f1a60efc4c21b`: `d5697214401b9ffc98a7c7e26bb4a93a3dc15909`.
- This sentence is a later commit on the same branch. The pull request head is that later commit. Do not add another commit after CI to paste a CI result.

## Done

### `--native-postgres`

Yuantus `scripts/verification/plm_personal_bom_paired/verify.py` and `native_server.py` at product head `8c0ef62ed` and docs head `dfcc24055` both accept `--native-postgres`. MetaSheet `verify.py` at `cdfcb27` did not. That leftover still applied.

This branch ports the switch:

- `verify.py` accepts `--native-postgres`. When set, the native child receives `PAIRED_NATIVE_POSTGRES=1` and `PAIRED_PG_SOCKET` for this run's disposable cluster. The proof records `native_database` as `postgresql` or `sqlite`.
- `native_server.py` creates disposable databases `yuantus_global`, `yuantus_identity`, and `yuantus_tenant_default_fixture-org` on that socket and points the three native URLs at `postgresql+psycopg`. Without the flag those URLs stay SQLite. PostgreSQL schema setup skips the SQLite `BEGIN`, matching the accepted runner.
- `ENABLE_METASHEET` stays the literal `'false'`. It is not an authorization bypass.
- The personal write-grant contract is unchanged: `purpose=bom_write`, `POST /api/v1/plm-bom-write-grant/verify`, `DELETE /api/v1/plm-bom-write-grant/grant`. Nothing proxies to or widens `/auth/plm-approval-grants`.
- The receipt preflight is unchanged. `verify.py` still requires and fingerprints `plm_bom_eco_intent_receipt.py`. It does not require `meta_bom_eco_intent_audit.py`.

### Historical fingerprints

`docs/development/plm-personal-bom-paired-http-verification-20261017.json` and `docs/development/plm-personal-bom-browser-verification-20261017.json` still name `src/yuantus/meta_engine/models/meta_bom_eco_intent_audit.py` with SHA-256 `43fa6b51817351911edb77a3a7aef3be881472f5de165c9fab3d0fc6d452f525`. Their `source_heads.native` is `1f2e36ceaf29536a82f6d6a35f69b22b913be0e4`. The contents API for `zensgit/yuantus-plm` returns no commit for that ref, and the paired HTTP file says the candidate was uncommitted. Rewriting the key or the hash would attach a 2026-10-17 digest to a different path. That leftover does not justify an edit. The JSON files are unchanged. The README now says they are not the current fingerprint list. The live harness still fingerprints `plm_bom_eco_intent_receipt.py`. A test fails if those historical hashes move, or if the live quoted fingerprint list returns to the old module.

### `ECO.created_by_id == 900`

Not added. Read at product head `8c0ef62ed`:

- `test_plm_bom_eco_intent_personal.py` `_assert_native` checks `ECO.created_by_id == 900` and, separately, one `AuditLog` row with `method == 'ECO-INTENT'` and `user_id == 42`. RBAC 900 is the ECO actor. It is not a column of that audit row. The receipt subject is 42.
- The accepted paired `native_server.py` at both `8c0ef62ed` and `dfcc24055` sets `exact_audit_authority` only from `(user_id, tenant_id, org_id) == (42, 'default', 'fixture-org')`. It does not read `created_by_id`.
- Putting 900 into that tuple would change the accepted AuditLog contract. A new required assert would change the pass condition of a paired run this environment cannot execute. The AuditLog assertions are unchanged.

## Undone

- No paired HTTP run and no browser run. This environment has no `yuantus` import, no `psycopg`, and no `initdb` on `PATH`. The unit tests stub `initdb` and `pg_ctl`. The native-server PostgreSQL test uses a fake `psycopg` module. OpenSSL at `/usr/bin/openssl` did run inside the two `verify.py` lane tests that get past the stub `initdb`. Those tests stop when the stub native child exits. They are not a PostgreSQL lane pass against product `8c0ef62ed`.
- `native_server.py` still watches the SQL text `meta_bom_eco_intent_audits`. The `routed` set is still unused. The accepted Yuantus runner does the same.
- `domain_audit_locations` is still reported and not asserted.
- Yuantus `create_all` versus Alembic, and `test_live_app_owns_the_eco_intent_post_route`, stay on the Yuantus Draft.

## Pending acceptance

- A real `--native-postgres` run of this MetaSheet `verify.py` against native product `8c0ef62ed`, with a real PostgreSQL cluster and the native virtualenv.
- The SQLite lane of the same command, separately. This note does not claim either lane.
- No merge, deploy, production enablement, or release. Green CI is not merge authorization. #7033 and #6425 stay open and Draft, and their heads stay at the SHAs above.

## Commands and counts

Pre-fix, after the new tests were added and before `verify.py`, `native_server.py`, and the README changed. The harness source was still `cdfcb27feea7494620b2e90a755f1a60efc4c21b`:

```sh
python3 scripts/verification/plm-personal-bom-paired/test_native_contract_preflight.py -v
```

`Ran 14 tests in 0.414s`. `FAILED (failures=5, errors=1)`. Passed 8, failed 5, errors 1, skipped 0. The failures were the missing `--native-postgres` flag, argparse hiding the missing-receipt failure, the missing native-server PostgreSQL branch, and the README. The error was `KeyError: 'native_database'` on the default lane.

Post-fix, on implementation commit `d5697214401b9ffc98a7c7e26bb4a93a3dc15909`. One earlier post-fix run failed the help test because argparse wraps the description. That assertion was collapsed to whitespace in the same commit. The counts below are the run after that adjustment:

```sh
python3 -m py_compile scripts/verification/plm-personal-bom-paired/verify.py \
  scripts/verification/plm-personal-bom-paired/native_server.py \
  scripts/verification/plm-personal-bom-paired/test_native_contract_preflight.py
python3 scripts/verification/plm-personal-bom-paired/test_native_contract_preflight.py -v
```

`py_compile` exited 0. Unittest: `Ran 14 tests in 0.768s`, `OK`. Passed 14, failed 0, errors 0, skipped 0.

No `pnpm` unit or integration suite was run. This diff does not change TypeScript, routes, or migrations.

## Remaining risks

- The PostgreSQL lane is wired and unit-tested with stubs. It has not been executed against Yuantus product `8c0ef62ed`. A real `psycopg` connection, `create_all` on PostgreSQL, or a native child that exits before the ready message can still fail the full chain.
- `exact_audit_authority` still does not recheck `ECO.created_by_id == 900`. That matches the accepted runner. It is not evidence that the ECO row's actor was checked.
- The 2026-10-17 files still describe the old module. Quoting them as the 2026-11-27 or 2026-12-02 contract would be wrong.
- A green CI result on this Draft is not merge or release authorization.
