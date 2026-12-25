# Time Machine two-scenario local repair verification

Status: local implementation and mocked verification PASS; native same-archive
qualification and the overall controlled-staging goal remain HOLD.

Owner approved the two-scenario contract on 2026-10-10. Implementation is on
`codex/tm-main7723-integration-20261009`, based on
`0a111bbd81c137a9eda0ed55264340f7ddf4b065`. The post-commit exact source receipt
and private logs are under `artifacts/tm-two-scenario-local-repair-20261010/`.

## Implementation

The existing backup driver now creates a source and two distinct empty owned
targets. Both import the same quiesced SQL dump and receive archive/custody
copies before either restore and before the source is removed. Imported manual
rows, nonce tuples, custody bytes and object-store identity are checked; each
child's actual database OID must match its registered target identity. All three
databases participate in identity-bound non-FORCE cleanup and residue census.

Scenario A retains official HTTP/launcher behavior, actual first-chunk process
death, natural lease expiry and fresh-process takeover. Scenario B stops the
official setup service normally, rejects an already-claimed job, and prepares
the actual local composition with canonical worker callbacks. The two logical
workers keep their genuine claim objects in the same test child. The old
original object must fail both binding and chunk calls with LEASE_LOST while
all public-table digests and the record-chain sequence remain unchanged.
The new claim then finishes through the real chunk and finalize APIs.

Both targets share the existing 5000+1, once-only row, first-chunk, aggregate,
derived-drain, attachment and fresh OFF rollback assertions. The pure receipt
judge requires both scenarios, identical generation/backup binding, distinct
target OIDs and each rollback witness. Tuple-only and incomplete results remain
HOLD with a nonzero CLI exit. A conditional source-code PASS is not an executed
native acceptance result.

No production `src/` file, feature flag, package/lockfile or workflow changed in
this repair. There was no native execution, platform-request submission, remote
publication, merge, deployment, staging flag window or customer data access.

## Local validation

All commands used Node 20.20.2 and the normal backend Vitest configuration.
No test-name filtering or retries were used locally.

| Check | Result | Scope |
| --- | --- | --- |
| 12 local acceptance/cleanup unit files | 94 PASS, 0 skipped | Actual receipt expressions, IPC validation, custody/process/path cleanup and mocked two-worker orchestration |
| Whole async-restore and local-startup unit neighbors | 38 PASS, 0 skipped | Existing facade/startup unit behavior; no live DB/native exercise |
| `tsc -p scripts/tsconfig.recovery-archive-acceptance.json --pretty false` | exit 0 | Existing acceptance scripts plus both new helpers |
| `pnpm validate:all` | exit 0 | Plugin manifest validation, lint, workspace type checks |
| `git diff --check` | exit 0 | Patch formatting |

The 28 new tests include SQL-observed natural-expiry ordering, exact original
claim reuse, invalid-input versus lease-loss discrimination, refused binding
and chunk calls, table/sequence mutation detection, cancellation, wrong
job/generation, and incomplete/mismatched pair judgement. The file is collected
by `vitest.config.ts`; the existing `Run core-backend tests` workflow step runs
the package's normal `test` command. The workflow was not changed or remotely run.

Two deliberate mutations were executed sequentially and restored byte-for-byte:

- Allow tuple-only qualification: 1 FAIL / 27 PASS; exit 1.
- Clone the old claim for the refusal call: 5 FAIL / 23 PASS; exit 1.

The restored full new test file then passed 28/28, exit 0. These repeated tests
are not added to the 132 distinct tests above. The initial focused command also
contained a nonexistent additional neighbor filename; only the 12 collected
files are counted. The actual whole-file neighbors were then run separately.

## Database-admission follow-up

The subsequent source audit found that `createOwnedDatabase` still rejected the
new stale target before either scenario could execute. A test invoking that
actual private function with a mocked database reproduced 3 FAIL / 5 PASS.
The creator now admits exactly the current run's source and two target names,
and records stale-target creation immediately after CREATE so that a later
identity-read failure cannot leave the cleanup flag unset.

The eight admission tests and four whole-file safety/cleanup/verdict neighbors
passed 32/32 with zero skips. Acceptance-script typechecking exited 0. Opening
the name guard caused 3 FAIL / 5 PASS; removing the creation flag caused
2 FAIL / 6 PASS. Source bytes were restored after each mutation, and the restored
eight tests passed. These are mocked checks; no database or native driver was
started. Earlier 132-test results remain historical evidence for the previous
commit and are not presented as rerun on this follow-up.

`pnpm validate:all` and `git diff --check` also exited 0 for this follow-up.

Private logs and the post-commit source receipt are under
`artifacts/tm-stale-target-admission-repair-20261010/`. This fixes a local
execution blocker; the remaining native and staging gates below are unchanged.

## Imported-control ordering follow-up

The next source audit found an older planned seeded control in the shared dump.
The production selector orders eligible jobs by creation time. Scenario A had
finished and drained its copy, but scenario B had not; its setup worker or either
controlled claim could therefore select the seeded job instead of the genuine
captured-archive job. A mocked execution of the actual driver's ordered control
and manual statements reproduced this failure before the repair.

Both targets now finish and drain their own imported control before admitting
their manual scenario. The existing control assertions were moved to a shared
test-only sibling module without dropping their finish, lifecycle, restored-row,
terminal, derived-effect or exactly-once checks. The worker launcher admits only
the matching owned database URL/name and exact archive/custody roots. Production
selection policy, job/lease rows, clocks and genuine claims are unchanged.

Ten whole unit files passed 93/93 with zero skips. Acceptance-script typechecking,
`pnpm validate:all` and patch formatting exited 0. Removing the second control
caused 1 FAIL / 16 PASS; allowing a different database URL caused 2 FAIL / 15 PASS;
ignoring derived completion caused 1 FAIL / 16 PASS. Both edited source files
were restored byte-for-byte, and the full 17-test file then passed.

The tests use mocked worker/database IO and a synthetic fork boundary. They do
not execute the native driver or start its services. Private logs and the exact
post-commit receipt are under `artifacts/tm-seeded-control-order-repair-20261010/`.
Earlier commits' test results remain historical. This follow-up has not been
published, remotely tested or deployed; the native and staging gates remain open.

## 2026-12-19 local witness hardening

The combined parent source `377ec5e3a67d50e12daac8a3b2954de69eeb6703` closes three test-driver evidence gaps without changing production recovery code. The stale-worker public-table snapshot now hashes PostgreSQL JSON text, retaining adjacent integers beyond JavaScript's safe range. Both manual targets now compare the restored attachment's record/field ownership, retained filename and MIME type, size, provider, deletion state and adopted storage object binding before reading its bytes. A worker that reports a business failure and exits with code 1 can trigger the existing owned-resource cleanup only after a matching terminal cleanup receipt and confirmed process and pool shutdown; manual targets additionally prove listener absence. A missing receipt, uncertain descendant, signal exit, timeout, unexpected socket error or earlier failed listener check still blocks cleanup.

Focused negative controls failed against the prior witness implementations and passed after each fix. On the combined parent tree, an isolated Node 20.20.2 / pnpm 10.33.0 run passed 15 related unit files / 163 tests with zero skipped; the acceptance-script TypeScript project and `pnpm validate:all` passed. Independent review checked the precision cast, applied attachment-stage schema and failure-cleanup boundary. The tests use synthetic IPC, SQL, socket and storage substitutes. They do not qualify native APFS execution, real backup restoration, staging, or rollback.

The first published witness head `1e13fe0333182cc411ac54c5241cb2dae4fc5b7b` reached the [Plugin System Tests unit job](https://github.com/zensgit/metasheet2/actions/runs/50484768042/job/155776190179). Its four changed witness files passed 99/99 with no skips, and the multitable real-DB job passed 4,436 tests with two unrelated existing skips. The unit job nevertheless failed after 37,868 passes because the unchanged Phase 5 required-samples Vitest wrapper killed its child at 120 seconds on each of three CI attempts. Earlier in that same workflow, the standalone 19-case required-samples run took 131.603 seconds (24 combined Phase 5 cases took 131.668 seconds), exceeding the wrapper deadline before the unit lane began. The prior successful head took 67.512 seconds in the standalone step. This is a bounded test-runner budget failure; it is not evidence that the live Phase 5 cache/latency samples were repaired or that the TM witness assertions failed.

The follow-up wrapper-only repair raises the child deadline to 300 seconds and the Vitest deadline to 330 seconds, preserving the 30-second termination margin, all 19 exact TAP count assertions, zero-skipped requirement, and each validator shell's own 60-second cap. The isolated Node 20.20.2 focused guard passed, with its 19/19 TAP assertion, in 39.094 seconds; focused typecheck, ESLint and diff-check passed. The repair still needs exact-new-head remote CI.

## 2026-12-19 OFF listener closure witness

Independent review found that the OFF rollback child accepted a 500 ms socket timeout or any socket error as proof its listener had closed. The parent probes a different ON port and cannot supply this missing OFF observation. The local rollback script now follows the existing ON probe: only `ECONNREFUSED` confirms closure; a successful connection reports listener residue, while timeout, an uncoded error or another error code reports `RECOVERY_LOCAL_ROLLBACK_LISTENER_UNCONFIRMED`. The error is carried through the existing values-free IPC path. SQL and attachment snapshots and resource cleanup remain in place.

Before the script repair, four new negative cases failed and ten cases passed; the connected-listener case already rejected. On the repaired parent source `d61690ba5317ce795c609cfcd2a3f9ac34e1a897`, seven related files passed 87/87 with zero skips on each of Node 20.20.2 and 24.14.1. The whole OFF attachment witness file passed 14/14, the adjacent runtime closure passed 60/60, and the acceptance-script and test type checks plus `git diff --check` passed. Independent review ran the exact 14-case file on Node 20.20.2; changing only the timeout outcome back to success made the timeout refusal case fail (13 pass, 1 fail), and restoring the patch returned 14/14. No native backup, APFS restore, staging flag or customer data was used. This local evidence does not qualify the held native and staging gates; the new head still needs remote CI.

## OFF child receipt validation

The manual target now checks each OFF child receipt for the two exact HTTP 503 responses and a safe integer table count before comparing the before and after results. The minimum count comes from the archive and scoped table lists used by the SQL witness. The child must still exit cleanly. The parent reports malformed receipts using a fixed error code.

Eight synthetic IPC cases reproduced the gap on the prior source, including a receipt with the table count and no HTTP results. On `c5e45517e4d567c8474e998c87ccfdcd4277db44`, the three focused suites passed 65/65 on Node 20.20.2 and the acceptance TypeScript check passed. Both child scripts loaded with their configured launcher arguments on Node 20.20.2 and 24.14.1 using an empty environment and no IPC input. Native APFS and staging execution still require explicit platform review.

## Remaining gates

| Gate | Verdict |
| --- | --- |
| Approved local contract and reviewable implementation | LOCAL PASS |
| Genuine current-source two-target APFS backup/restore and full cleanup | HOLD; not attempted while historical platform review is unresolved |
| Independent implementation review and exact-source required remote CI | OPEN |
| Phase 5 live failure attribution and deployed identity | PARTIAL / OPEN; unchanged by this repair |
| Independently durable staging provider and staging test key | OPEN |
| Owner staging configuration, deployment/flag window and rollback authorization | OPEN |
| Actual staging and rollback acceptance / TM overall completion | OPEN |

The original controlled-staging objective is preserved. Approval of this local
repair does not grant any of the remaining external execution gates.

## Takeover and derived effect evidence (2026-12-21 UTC)

The tests use synthetic messages and an isolated relational fixture. Native execution and staging remain on HOLD.

- On `1891942cc` and `e8eea5077`, 12 incorrect finalization responses each went undetected, including a return to worker A's fence. Separately, the previous row and completion checks accepted ten inconsistent sets of 5001 completed effects on each of PostgreSQL 14, 15, 16 and 17.
- With `faf6b39b0` applied to both versions, Node 20.20.2 and 24.14.1 each passed all 20 local suites. The parent passed 329/329 and the full stack passed 340/340 per Node version. The command was `pnpm --filter @metasheet/core-backend exec vitest run --retry=0 --maxWorkers=3 --minWorkers=1 tests/unit/multitable-recovery-local-`. An initial run refused 23 cases because the workspace filesystem had multiple mounts. The rerun used a private, singly mounted ext4 temporary filesystem with the original checks and the ordinary workspace user.
- The acceptance TypeScript configuration included the new module and passed on both versions. The child module loaded with its configured Node arguments on both Node versions, with an empty environment and no IPC input. The parent passed `pnpm validate:all`.
- For the SQL check, create 5001 synthetic current rows, two scalar operations with 5000 and 1 revisions, and one separate attachment revision. Give each scalar revision one completed effect. Keep the valid control, then change a single relationship per savepoint. Exercise duplicate and swapped record IDs, unrelated and attachment revision IDs, wrong operation, sheet, effect field, revision field and action, and an extra revision. Also check an unfinished effect, another job and a different revision source. On each PostgreSQL version the parent on Node 20 and the full stack on Node 24 accepted the control and refused all 13 variants. Transactions were rolled back. These were isolated tables with the columns used by the queries, without running the restore worker.
- Independent review checked the production finalizer, worker reclaim path, revision writer and effect enqueue against the new checks. Exact-source remote CI, a real shared archive, lease timing, rollback and cleanup evidence still require separate verification.
