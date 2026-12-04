# Personal BOM native-postgres paired run (2026-12-04)

Draft follow-up to Draft #7043. This note records one fresh execution of MetaSheet `scripts/verification/plm-personal-bom-paired/verify.py` at `3814a4d15f082cf3f63bf9c38aff9381188cc116`. It does not move that commit, Draft #7033, Draft #6425, or any Yuantus ref.

The harness itself is unchanged. This commit adds the note and the proof files only.

## SHAs that were executed

| Checkout | Role | SHA |
| --- | --- | --- |
| MetaSheet `--meta-checkout` `/agent/repos/metasheet2` | #7043 harness | `3814a4d15f082cf3f63bf9c38aff9381188cc116` |
| Yuantus `--native-checkout` `/agent/repos/yuantus-plm` | accepted product head | `8c0ef62eddb8705eca225fb28f345056ab79095c` |

Both trees were clean at those SHAs when the commands ran (`git status --porcelain` empty; `node_modules` is ignored). `source_stable` is true on both proofs. Yuantus was cloned read-only and left detached at `8c0ef62ed`. Nothing was pushed to `zensgit/yuantus-plm`.

Pinned refs that this branch does not update:

- MetaSheet #7043 `cursor/plm-bom-native-postgres-harness-aad7` `3814a4d15f082cf3f63bf9c38aff9381188cc116`
- MetaSheet #7033 `cdfcb27feea7494620b2e90a755f1a60efc4c21b`
- MetaSheet #6425 `139c5f53b9680bc5fb7d46f24c752a5d1b0cd9bb`
- Yuantus #449 docs head `dfcc24055a8a7b4868503878e2c86a40d443a2f9`; product head `8c0ef62eddb8705eca225fb28f345056ab79095c`
- Yuantus #470 `f814d4b59c27df2c74c3aa14b009dfd14629f4c1`
- Yuantus #483 `71f563069dc0e55e04b054892387a922dee870a5`

## Done

The HTTP lane ran to completion on these heads.

`native_database` is `postgresql`. Three Meta processes restarted (`meta_pid` 6786, 6865, 6901). Final native report:

- quantity 8, ecos 1, eco_receipts 1, domain_audits 1
- `domain_audit_locations`: `["global"]` (reported, not asserted by `verify.py`)
- `exact_audit_authority` true, `no_tenant_authority_copies` true, `dependency_overrides` 0
- grants 3, revoked_grants 3, `exact_grant_authority` true
- `dropped_response_count` 2
- one line audit: Auth user 42, tenant `default`, org `fixture-org`, part `part`, line `line`, status `applied`, quantity 1 → 8
- every native mutation credential is `bom_write` (line PATCH 200 ×2, line PATCH 401 ×1, eco-intent POST 200 ×2, eco-intent POST 401 ×1)
- `same_provider_keys_across_process_restarts` true
- `untrusted_certificate_rejected` true
- `native_child_exit` 0, `native_cleanup` true, `postgres_stopped` true, `owned_runtime_removed` true
- `seconds` 5.15

Phase results: `line-unknown` lost line 503 and refused a changed payload 409; `eco-unknown` line retry 401, line recovered 200, lost ECO 503; `complete` ECO retry 401, ECO recovered 200, wrong Meta tenant 403, after unbind 409, binding secrets cleared. Child exit 0 on each phase.

The receipt file was present and fingerprinted. `meta_bom_eco_intent_audit.py` was not required and is absent at the native head.

`schema_setup` is not a field of the emitted JSON. `native_server.py` line 51 assigns a local dict and never reads it:

`schema_mode` `migrations`, `schema_setup` `full global/identity metadata; official seed-meta tenant provisioning builder, not Alembic acceptance`.

The field the proof does write is `schema_limits`:

`Native official tenant provisioning metadata builder, not full native Alembic acceptance. Meta personal migrations actual, ancillary tables minimal fixture. HTTP application assembled from actual routes/global JWT middleware and actual DataSourceManager; no full index lifecycle acceptance.`

The contract was not edited. `purpose=bom_write`, `POST /api/v1/plm-bom-write-grant/verify`, and `DELETE /api/v1/plm-bom-write-grant/grant` stay as they are in the #7043 harness. `ENABLE_METASHEET` stays the literal `'false'` in `native_server.py`. Nothing in this run proxies to `/auth/plm-approval-grants`. `ECO.created_by_id == 900` was not added to `exact_audit_authority`. The 2026-10-17 fingerprint JSON files were not rewritten.

## Not done

The browser lane ran and failed inside the harness before any UI assertion. It is not a UI pass, and it is not a skip.

Playwright Chromium was installed outside the harness into an existing cache, then passed in with `--browser-cache`. The harness did not install a browser. Chromium 143.0.7499.4 (Playwright build v1200) launched on its own before the lane. The lane then loaded Vite and threw:

```text
TypeError: createServer is not a function
    at verifyBrowser (scripts/verification/plm-personal-bom-paired/browser_check.mts:13:22)
```

`browser_check.mts` line 8 destructures `createServer` from the Vite module namespace. This lockfile resolves Vite 5.4.21 `index.cjs`. The log also prints Vite's CJS Node API deprecation. At native product `8c0ef62ed`, `scripts/verification/plm_personal_bom_paired/browser_check.mts` lines 8–9 take `createServer` from `viteModule.default` when the namespace has no `createServer`. This MetaSheet file does not. No selector ran. Native state at the failure report was still quantity 1, ecos 0, receipts 0, domain_audits 0, grants 1, revoked_grants 0, dropped responses 0. The disposable cluster was still removed (`postgres_stopped` true, `owned_runtime_removed` true, `native_cleanup` true).

This draft does not patch that import. A patch would make the next browser execution a different MetaSheet head than `3814a4d15`.

Also not done:

- The SQLite lane (`verify.py` without `--native-postgres`) was not run.
- No pytest unit suite was re-run. The earlier #7043 unit tests that stub `initdb` are not this result.
- No merge, deploy, release, or production enablement. Green CI on this Draft is not merge authorization.
- #348 tips `8174500c7` / `5d4546bc4` and deferred #349 grants-page UI / membership-state cases were not implemented.

## Pending acceptance

- Reviewer acceptance of the HTTP proof on these two SHAs.
- A browser run that gets past Vite `createServer` on a later harness commit. This boot failure is not that acceptance.
- No merge. #7043, #7033, and #6425 stay Draft, and the pinned SHAs above stay where they are.

## Commands and counts

Environment around the harness, not performed by `verify.py`: PostgreSQL 16.15 (`/usr/lib/postgresql/16/bin`, `initdb` and `pg_ctl` present), OpenSSL at `/usr/bin/openssl`, Node v20.20.2, tsx 4.20.6, MetaSheet `pnpm install --frozen-lockfile` (exit 0) plus the esbuild install scripts pnpm had skipped, and a native venv at `/home/ubuntu/yuantus-paired-venv` installed from Yuantus `requirements.lock` at `8c0ef62ed` (`psycopg` 3.2.13) plus `pytest`. The venv `python` is a symlink. The package-created PostgreSQL 16 cluster was down before the run. The harness created and deleted its own socket cluster under `/tmp`. The 2026-11-26 paired evidence was not reused.

HTTP lane, exit 0. Passed the script's assertions. Failed 0. Skipped 0.

```sh
python3 scripts/verification/plm-personal-bom-paired/verify.py \
  --meta-checkout /agent/repos/metasheet2 \
  --native-checkout /agent/repos/yuantus-plm \
  --python /home/ubuntu/yuantus-paired-venv/bin/python \
  --node /home/ubuntu/.nvm/versions/node/v20.20.2/bin/node \
  --tsx /agent/repos/metasheet2/node_modules/.pnpm/tsx@4.20.6/node_modules/tsx/dist/cli.mjs \
  --pg-bin /usr/lib/postgresql/16/bin \
  --native-postgres \
  --output /home/ubuntu/plm-paired-proof/native-postgres-proof.json
```

Committed copy: `docs/development/plm-personal-bom-native-postgres-paired-http-20261204.json`.

Browser lane, exit 1. The process ran. UI checks passed 0, failed before the first selector, skipped 0. This is a harness boot failure, not an all-skipped run and not a pass.

```sh
python3 scripts/verification/plm-personal-bom-paired/verify.py \
  --meta-checkout /agent/repos/metasheet2 \
  --native-checkout /agent/repos/yuantus-plm \
  --python /home/ubuntu/yuantus-paired-venv/bin/python \
  --node /home/ubuntu/.nvm/versions/node/v20.20.2/bin/node \
  --tsx /agent/repos/metasheet2/node_modules/.pnpm/tsx@4.20.6/node_modules/tsx/dist/cli.mjs \
  --pg-bin /usr/lib/postgresql/16/bin \
  --native-postgres \
  --browser \
  --browser-cache /home/ubuntu/ms-playwright \
  --output /home/ubuntu/plm-paired-proof/native-postgres-browser-proof.json
```

Committed copy: `docs/development/plm-personal-bom-native-postgres-paired-browser-20261204.json`. Sanitized child log: `docs/development/plm-personal-bom-native-postgres-paired-browser-20261204.failure.txt`.

### Fingerprints from the HTTP proof

`source_heads.meta` `3814a4d15f082cf3f63bf9c38aff9381188cc116`

`source_heads.native` `8c0ef62eddb8705eca225fb28f345056ab79095c`

`source_sha256.native` of `src/yuantus/meta_engine/models/plm_bom_eco_intent_receipt.py`:

`21e305c4e47edf72d1e9801da3cbca71dde946e549a1e665bae5619ec5f0f2ef`

`harness_sha256`:

- `verify.py` `045ab7201cb0d68c4e84d126e7276d4af24982abdbf1aba2d0c07be1cbe5de69`
- `native_server.py` `c901dde2821d5730f1c312646a2ab16ffdd02208d57a8bd8de88289c14a8ef5f`
- `meta_server.mts` `b57c469209933400db605a72ddcc867c5649103ca92c59f486233cd24a282387`
- `browser_check.mts` `84fad325b2c6438a48c1ef2520965ad91f4fc769a8c715b9c62488082139d894`

The full `source_sha256` map for the listed Meta and native files is in the HTTP proof. The browser proof records the same heads and the same receipt hash; its `failure` is `Meta child failed at browser; sanitized log saved beside output`.

## Remaining risks

- The browser lane never reached the Vue panel. A later one-line import change can still fail on a selector. That later run would be a different MetaSheet head.
- `schema_setup` is source text, not a proof field. `schema_limits` is what this execution recorded. Schema setup remains `create_all` plus the official tenant provisioning metadata builder, not Alembic acceptance, and not a full Meta `index.ts` lifecycle.
- `exact_audit_authority` checks the AuditLog tuple `(42, 'default', 'fixture-org')`. It does not check `ECO.created_by_id`.
- `domain_audit_locations` showed `global` and is not an assertion.
- The HTTP pass is these two SHAs and these fingerprints. It is not a pass for another checkout, the SQLite lane, or a customer deployment.
- A green CI result on this Draft is not merge or release authorization.
