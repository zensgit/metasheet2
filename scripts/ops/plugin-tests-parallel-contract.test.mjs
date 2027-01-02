import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { isQuotedInTestExclude, parseYamlDocument, realDbStepWholeFileArgs, requireExecutableRealDbStep } from './ci-realdb-step-contract.mjs'
import { REQUIRED_SHARDS, REQUIRED_SUITES, requireSuccessfulSuites, shardOutputs } from './plugin-tests-required-gate.mjs'
import { requiredSuiteJob, requiredSuiteJobBody, SHARDED_SUITE, shardPassedStep, shardsOfCommand } from './plugin-tests-workflow-contract.mjs'

const workflow = readFileSync(new URL('../../.github/workflows/plugin-tests.yml', import.meta.url), 'utf8')
const baseline = JSON.parse(readFileSync(new URL('./fixtures/plugin-tests-serial-baseline-20261030.json', import.meta.url)))
const nodeMatrix = '${{ matrix.node-version }}'

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}

const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
const inventoryStep = {
  name: 'Parallel test inventory and required-gate contract',
  run: 'node --test scripts/ops/plugin-tests-parallel-contract.test.mjs',
}
const batchConfigReuseContractsStep = {
  name: 'Batch configuration reuse test-lane contract',
  id: 'batch-config-reuse-ci-contract',
  run: 'node --test scripts/ops/multitable-batch-config-reuse-ci-wiring.test.mjs',
}
const commercialLicenseStep = {
  name: 'Offline commercial license and open-core boundaries',
  run: 'node --test scripts/ops/commercial-license-tool.test.mjs\nnode scripts/ops/open-core-boundary-ratchet.mjs\n',
}
// Explicit additive contracts steps: suites promoted from the non-required k3wise-offline-poc job.
const closeoutContractsStep = {
  name: 'DingTalk closeout env and OAuth-stability contracts (required lane)',
  run: 'node --test \\\n  scripts/ops/dingtalk-closeout-env-contract.test.mjs \\\n  scripts/ops/dingtalk-oauth-stability-metrics-auth-contract.test.mjs \\\n  scripts/ops/dingtalk-oauth-stability-metrics-only-contract.test.mjs \\\n  scripts/ops/dingtalk-oauth-stability-metrics-only-fullscript.test.mjs \\\n  scripts/ops/github-dingtalk-oauth-stability-summary.test.mjs\n',
}
// Explicit additive contracts step: the lifecycle canary exclusion consistency contract (standalone;
// the canary contract suite itself must never be referenced by plugin-tests.yml).
const canaryExclusionConsistencyStep = {
  name: 'DingTalk lifecycle canary exclusion consistency contract (required lane)',
  run: 'node --test scripts/ops/dingtalk-lifecycle-canary-exclusion-consistency.test.mjs',
}
const directoryWiringContractsStep = {
  name: 'Directory grant-table, deprovision-writer and access-graph-mutex CI-wiring contracts (required lane)',
  run: 'node --test \\\n  scripts/ops/directory-grant-table-ci-wiring.test.mjs \\\n  scripts/ops/directory-deprovision-writer-ci-wiring.test.mjs \\\n  scripts/ops/directory-access-graph-mutex-ci-wiring.test.mjs \\\n  scripts/ops/directory-deprovision-provider-scope-ci-wiring.test.mjs\n',
}
const approvalRoutingWiringContractStep = {
  name: 'Approval routing real-DB suites CI-wiring contract (required lane)',
  run: 'node --test scripts/ops/approval-routing-prerequisite-ci-wiring.test.mjs',
}
// Explicit additive multitable-db step: two mock-pool API files run before the real-DB service starts.
const multitableMockedApiStep = {
  name: 'Run multitable mocked API integration (attachments + record/form)',
  if: "matrix.node-version == '20.x'",
  run: 'pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run \\\n'
    + '  tests/integration/multitable-attachments.api.test.ts \\\n'
    + '  tests/integration/multitable-record-form.api.test.ts \\\n'
    + '  --reporter=default\n',
}
const permissionStep = {
  name: 'Admin write-route inventory and permission preflight',
  run: 'pnpm --filter @metasheet/core-backend exec vitest run \\\n  tests/unit/admin-mounts-write-gate-guard.test.ts \\\n  tests/unit/admin-directory-routes.test.ts \\\n  tests/unit/admin-directory-5xx-values-free.test.ts\n',
}
// Explicit additive change to the runtime-db lock-protocol real-DB step (R-71 gate 10, owner f1/g1): a JSON
// report on the same vitest command plus a zero-skip check over it. Both are asserted exactly once, at their
// reviewed position, then stripped so the frozen original command is still compared byte-for-byte.
const lockProtocolStepId = 'external-system-delete-bind-lock-protocol-real-db'
const lockProtocolJsonReporter = ' --reporter=json --outputFile.json=../../artifacts/yida-realdb/lock-protocol-vitest.json'
const lockProtocolZeroSkipLine = 'node scripts/ops/vitest-zero-skip.mjs artifacts/yida-realdb/lock-protocol-vitest.json 16\n'
// Explicit additive suite in the same step (slice Y9, the YiDa issue-confirm write-back wiring): one whole file at its
// reviewed position, right after the delivery-runner suite; asserted once, then stripped like the two additions above.
const lockProtocolWritebackAddition = '  tests/integration/stock-preparation-yida-issue-confirm-writeback-realdb.test.ts \\\n'
const lockProtocolWritebackPredecessor = '  tests/integration/stock-preparation-yida-delivery-runner-realdb.test.ts \\\n'
// Explicit additive runtime-db step. Spliced out before the frozen step-hash comparison.
const permissionLifecycleStep = {
  name: 'Run permission lifecycle real-DB gate',
  id: 'permission-lifecycle-realdb',
  if: "matrix.node-version == '20.x'",
  env: {
    DATABASE_URL: 'postgresql://postgres@localhost:5432/metasheet_test',
    EXPECT_DB: '1',
    RBAC_BYPASS: 'false',
    RBAC_TOKEN_TRUST: 'false',
    PRODUCT_MODE: 'plm-workbench',
  },
  run: [
    ': "${DATABASE_URL:?DATABASE_URL is required for permission lifecycle real-DB gate}"',
    'mkdir -p artifacts/grok-permission-lifecycle-ci',
    'pnpm --filter @metasheet/core-backend exec vitest --config vitest.permission-lifecycle.config.ts run \\',
    '  tests/integration/permission-lifecycle-realdb.test.ts \\',
    '  tests/integration/permission-role-delete-realdb.test.ts \\',
    '  --reporter=verbose --reporter=json --outputFile.json=../../artifacts/grok-permission-lifecycle-ci/permission-lifecycle-vitest.json',
    'node scripts/ops/vitest-zero-skip.mjs artifacts/grok-permission-lifecycle-ci/permission-lifecycle-vitest.json 2',
    '',
  ].join('\n'),
}

// Additive zero-skip database gate for private learning results.
const assignmentResultExportStep = {
  name: "Run learning assignment results export real-DB gate",
  id: "elearning-assignment-results-export-realdb",
  if: "matrix.node-version == '20.x'",
  env: {"DATABASE_URL":"postgresql://postgres@localhost:5432/metasheet_test"},
  run: [
    ": \"${DATABASE_URL:?DATABASE_URL is required for the assignment results gate}\"",
    "mkdir -p artifacts/elearning-assignment-results",
    "pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run \\",
    "  tests/integration/elearning-assignment-results-source.db.test.ts \\",
    "  tests/integration/elearning-assignment-results-snapshot.db.test.ts \\",
    "  tests/integration/elearning-assignment-results-http.db.test.ts \\",
    "  tests/integration/elearning-onboarding-followup.db.test.ts \\",
    "  --reporter=dot --reporter=json \\",
    "  --outputFile.json=\"$PWD/artifacts/elearning-assignment-results/vitest.json\"",
    "node scripts/ops/vitest-zero-skip.mjs artifacts/elearning-assignment-results/vitest.json 4",
    "",
  ].join('\n'),
}

const permissionBrowserDatabase = {
  image: 'postgres:16',
  env: {
    POSTGRES_USER: 'postgres',
    POSTGRES_PASSWORD: 'synthetic_ci_only',
    POSTGRES_DB: 'permission_boundaries_synthetic',
    POSTGRES_INITDB_ARGS: '--locale=C --encoding=UTF8',
  },
  ports: ['127.0.0.1:5433:5432'],
  options: '--health-cmd "pg_isready -U postgres -d permission_boundaries_synthetic" --health-interval 5s --health-timeout 5s --health-retries 20',
}
const permissionBrowserMigration = 'env -u MIGRATION_EXCLUDE -u MIGRATION_INCLUDE_SUPERSEDED_LEGACY_SQL pnpm --filter @metasheet/core-backend db:migrate'
const permissionBrowserCaseCount = 'node -e \'if (require("./artifacts/permission-browser-ci/vitest.json").numPassedTests !== 2) throw new Error("Expected two permission browser cases")\''
const permissionBrowserStep = {
  name: 'Run permission browser real-DB gate',
  id: 'permission-browser-realdb',
  if: "matrix.node-version == '20.x'",
  env: {
    ...permissionLifecycleStep.env,
    DATABASE_URL: 'postgresql://postgres:synthetic_ci_only@127.0.0.1:5433/permission_boundaries_synthetic',
    DELEGATED_SCOPE_EXACT_DEPARTMENT_ENABLED: 'false',
  },
  run: [
    ': "${DATABASE_URL:?DATABASE_URL is required for permission browser real-DB gate}"',
    permissionBrowserMigration,
    'mkdir -p artifacts/permission-browser-ci',
    'pnpm --filter @metasheet/core-backend exec vitest --config vitest.permission-browser.config.ts run \\',
    '  tests/integration/permission-browser-realdb.test.ts \\',
    '  --reporter=verbose --reporter=json --outputFile.json=../../artifacts/permission-browser-ci/vitest.json',
    'node scripts/ops/vitest-zero-skip.mjs artifacts/permission-browser-ci/vitest.json 1',
    permissionBrowserCaseCount,
    '',
  ].join('\n'),
}

// Explicit additive runtime-db step (C1/S2 synthetic integration preview): its own whole-file EXPECT_DB
// step, immediately after the external-system / YiDa real-DB lane, which itself stays byte-identical.
const syntheticPreviewRealDbStep = {
  name: 'Run synthetic integration preview real-DB proofs',
  id: 'automation-synthetic-preview-real-db',
  if: "matrix.node-version == '20.x'",
  env: { DATABASE_URL: 'postgresql://postgres@localhost:5432/metasheet_test', EXPECT_DB: '1' },
  run: ': "${DATABASE_URL:?DATABASE_URL is required for the synthetic integration preview real-DB proofs}"\n'
    + 'pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run \\\n'
    + '  tests/integration/automation-synthetic-preview-realdb.test.ts \\\n'
    + '  tests/integration/automation-synthetic-preview-host-realdb.test.ts \\\n'
    + '  --reporter=verbose\n',
}

const phase5CacheStep = {
  name: 'Run Phase 5 cache and required sample contracts',
  run: 'node --test scripts/ops/phase5-cache-hit-rate-contract.test.mjs scripts/ops/phase5-required-samples-contract.test.mjs\n',
}
const directoryClientLintStep = {
  name: 'Run DingTalk directory client lint',
  if: "matrix.node-version == '20.x'",
  'working-directory': 'packages/core-backend',
  run: 'pnpm exec eslint --no-cache src/integrations/dingtalk/client.ts src/integrations/dingtalk/directory-response-ids.ts src/directory/directory-sync.ts src/directory/directory-department-cycle.ts src/directory/directory-adapter.ts src/directory/directory-adapter-registry.ts src/directory/adapters/index.ts src/directory/adapters/dingtalk-directory-adapter.ts src/directory/directory-user-pagination.ts src/directory/department-manager-enrichment.ts src/integrations/wecom/client.ts src/directory/adapters/wecom-directory-adapter.ts src/directory/adapters/wecom-directory-errors.ts src/auth/external/wecom-identity-adapter.ts',
}

function resultUpload(suite) {
  return {
    name: `Upload ${suite} test results`, if: 'always()', uses: 'actions/upload-artifact@v4',
    with: {
      name: `test-results-${suite}-${nodeMatrix}`,
      path: 'packages/core-backend/coverage/\npackages/core-backend/test-results/\n',
    },
  }
}

const grantDbFiles = [
  'tests/integration/admin-grant-receiving-reader.db.test.ts',
  'tests/integration/admin-grant-receiving-invalidation.db.test.ts',
  'tests/integration/security-action-attempt-admission.db.test.ts',
  'tests/integration/security-action-session-flight-migration.db.test.ts',
  'tests/integration/admin-grant-receiving-first-birth.db.test.ts',
  'tests/integration/admin-grant-target-ceremony.db.test.ts',
  'tests/integration/admin-grant-actor-inputs.db.test.ts',
  'tests/integration/admin-grant-proof.db.test.ts',
  'tests/integration/strict-login-grant-scope.db.test.ts',
  'tests/integration/admin-login-grant-command.db.test.ts',
  'tests/integration/auth-b2-issuer-provenance.db.test.ts',
  'tests/integration/ordinary-session-renewal.db.test.ts',
  'tests/integration/dingtalk-corp-backfill-scope.db.test.ts',
  'tests/integration/strict-credential-chain.db.test.ts',
  'tests/integration/strict-dingtalk-entry.db.test.ts',
  'tests/integration/realtime-authority-read.db.test.ts',
  'tests/integration/realtime-revalidation.db.test.ts',
  'tests/integration/realtime-yjs-startup-wiring.db.test.ts',
  'tests/integration/realtime-acting-org.db.test.ts',
  'tests/integration/server-stop-open-connections.db.test.ts',
  'tests/integration/api-token-issuance-fence.db.test.ts',
  'tests/integration/security-events-schema.db.test.ts',
  'tests/integration/security-events-directory.db.test.ts',
  'tests/integration/yjs-control-migration.db.test.ts',
  'tests/integration/yjs-heartbeat-migration.db.test.ts',
  'tests/integration/yjs-document-store.db.test.ts',
  'tests/integration/yjs-two-processes.db.test.ts',
  'tests/integration/user-access-protocol.db.test.ts',
  // MO-A1a directory sources (own scratch database, all migrations).
  'tests/integration/org-directory-sources.db.test.ts',
  // MO-A1a attack round 4: the reds (own scratch database) and the recovered regressions.
  'tests/integration/org-directory-sources-attacks.db.test.ts',
  'tests/integration/org-directory-sources-regression.db.test.ts',
  // MO-A1a repair, negative test round 5 (own scratch database).
  'tests/integration/org-directory-sources-attacks-round5.db.test.ts',
  // MO-A1b enforcing mode and source commands (own scratch database, all migrations).
  'tests/integration/org-directory-sources-enforcing.db.test.ts',
  // MO-S2b reference manifests vs the migrated schema (own scratch database, all migrations).
  'tests/integration/org-reference-manifests.db.test.ts',
  // MO-S2b attack round 4: the reds and the recovered regressions (own scratch database).
  'tests/integration/org-reference-manifests-attacks.db.test.ts',
  'tests/integration/org-reference-manifests-regression.db.test.ts',
  // MO-S2b repair, negative test round 5.
  'tests/integration/org-reference-manifests-attacks-round5.db.test.ts',
  'tests/integration/org-reference-manifests-regression-round5.db.test.ts',
  // MO-A2a organization registry (own scratch database, all migrations).
  'tests/integration/org-registry.db.test.ts',
  // MO-A2b organization lifecycle (own scratch database, all migrations).
  'tests/integration/org-lifecycle.db.test.ts',
  // MO-A2b review round 6: directory by acting organization, compatibility responses, fallback acceptance (own scratch).
  'tests/integration/directory-acting-org.db.test.ts',
  'tests/integration/directory-compat-responses.db.test.ts',
  'tests/integration/multi-org-latch-fallback.db.test.ts',
  // MO-A3a home organization (own scratch database, all migrations).
  'tests/integration/org-home.db.test.ts',
  'tests/integration/org-home-isolation.db.test.ts',
  'tests/integration/org-member-groups.db.test.ts',
  'tests/integration/org-people-candidates.db.test.ts',
  'tests/integration/org-root-tables.db.test.ts',
  // First admission and linking of people through a directory (own scratch database).
  'tests/integration/identity-first-admission-org.db.test.ts',
  'tests/integration/identity-link-existing-org.db.test.ts',
  // MO-S1 strict sessions (own scratch database).
  'tests/integration/strict-session.db.test.ts',
  // MO-S2a entry matrix (own scratch database).
  'tests/integration/org-entry-points-matrix.db.test.ts',
  // MO-S1: the ways around the strict session gate (own scratch database).
  'tests/integration/strict-session-bypasses.db.test.ts',
  // MO-H1: the fence around bases and sheets, from the resolvers (own scratch databases).
  'tests/integration/multitable-org-fence-resolvers.db.test.ts',
  // Background work on sheets of two organizations (own scratch database).
  'tests/integration/multitable-org-fence-background.db.test.ts',
  // Departures of a member of several organizations, and what is left to them there (own scratch databases).
  'tests/integration/deprovision-other-org-membership.db.test.ts',
  'tests/integration/departed-member-abilities.db.test.ts',
  'tests/integration/lost-rights-org.db.test.ts',
  // Multitable API token organizations (own scratch database).
  'tests/integration/multitable-api-token-org.db.test.ts',
  'tests/integration/multitable-webhook-org.db.test.ts',
  'tests/integration/record-subscription-org.db.test.ts',
  // Approval templates, starts and delegations of two organizations, and whom they may name (own scratch databases).
  'tests/integration/approval-template-org.db.test.ts',
  'tests/integration/approval-principals-org.db.test.ts',
  // MO-H0 hard-rule scan (own scratch database, all migrations).
  'tests/integration/org-hard-rule-scanner.db.test.ts',
  'tests/integration/org-multitable-bases.db.test.ts',
  'tests/integration/multitable-org-fence-bases.db.test.ts',
  'tests/integration/multitable-org-fence.db.test.ts',
  'tests/integration/dingtalk-outbound-org.db.test.ts',
  'tests/integration/audit-files-org.db.test.ts',
  'tests/integration/strict-mode-closed-surfaces.db.test.ts',
  'tests/integration/multitable-cross-org-reference-wall.db.test.ts',
  'tests/integration/multitable-cross-org-values-wall.db.test.ts',
  'tests/integration/integration-core-org-doors.db.test.ts',
  'tests/integration/approval-projection-org.db.test.ts',
  'tests/integration/approval-breach-org.db.test.ts',
  'tests/integration/org-people-grants.db.test.ts',
  'tests/integration/org-people-cells.db.test.ts',
  'tests/integration/org-grant-writers.db.test.ts',
  'tests/integration/org-role-owners.db.test.ts',
  'tests/integration/org-remaining-columns.db.test.ts',
  'tests/integration/org-object-cases-h10p-actions-extra.db.test.ts',
  'tests/integration/org-object-cases-h10p-actions-handoffs.db.test.ts',
  'tests/integration/org-object-cases-h10p-actions.db.test.ts',
  'tests/integration/org-object-cases-h10p-aftersales-extra.db.test.ts',
  'tests/integration/org-object-cases-h10p-aftersales-recipients.db.test.ts',
  'tests/integration/org-object-cases-h10p-aftersales.db.test.ts',
  'tests/integration/org-object-cases-h10p-core-extra.db.test.ts',
  'tests/integration/org-object-cases-h10p-core-plugin.db.test.ts',
  'tests/integration/org-object-cases-h10p-core.db.test.ts',
  'tests/integration/org-object-cases-h10p-customer-packs.db.test.ts',
  'tests/integration/org-object-cases-h10p-fill-history.db.test.ts',
  'tests/integration/org-object-cases-h10p-prep-extra.db.test.ts',
  'tests/integration/org-object-cases-h10p-prep-provision.db.test.ts',
  'tests/integration/org-object-cases-h10p-prep-sheets.db.test.ts',
  'tests/integration/org-object-cases-h10p-prep.db.test.ts',
  'tests/integration/org-object-cases-h10p-projects-dispatch.db.test.ts',
  'tests/integration/org-object-cases-h10p-projects-extra.db.test.ts',
  'tests/integration/org-object-cases-h10p-projects-refresh.db.test.ts',
  'tests/integration/org-object-cases-h10p-projects.db.test.ts',
]

// Two of the original jobs were later split again for speed. Each new leg is checked exactly and then joined
// back, so the frozen inventory below still compares every original step, byte for byte: a file or a step
// that got lost, duplicated or changed in the split cannot reproduce the original command.
const splitLegs = { [SHARDED_SUITE]: 'unit', 'attendance-plugin-db': 'attendance-db' }
const attendancePluginLine = '  tests/integration/attendance-plugin.test.ts \\\n'
const attendancePluginPredecessor = '  tests/integration/attendance-import-user-identity.db.test.ts \\\n'

// Checks the leg's own copy of the workspace (and database) setup and returns the steps after it.
function stepsAfterSetup(doc, leg, setupIndexes) {
  assert.ok(doc.jobs[leg], `Missing required suite ${leg}`)
  const steps = structuredClone(doc.jobs[leg].steps)
  const setup = steps.splice(0, setupIndexes.length)
  const log = setup.find(step => step.name === 'Upload install log on failure')
  assert.equal(log?.with?.name, `install-log-${nodeMatrix}-${leg}${leg === SHARDED_SUITE ? '-${{ matrix.shard }}' : ''}`)
  log.with.name = `install-log-${nodeMatrix}`
  assert.deepEqual(setup.map(digest), setupIndexes.map(index => baseline.steps[index].sha256), `${leg} must keep the original setup`)
  return steps
}

function joinSplitLegs(doc) {
  const joined = structuredClone(doc)
  const workspaceSetup = [0, 1, 60, 61, 62, 63, 64, 65, 66]

  const coreSteps = stepsAfterSetup(doc, SHARDED_SUITE, workspaceSetup)
  const upload = resultUpload(SHARDED_SUITE)
  upload.with.name += '-${{ matrix.shard }}'
  const total = shardsOfCommand(coreSteps[0]?.run).length
  // `run test` is the same package script as `test`; only that spelling hands extra flags on in every pnpm version.
  const sharded = `pnpm --filter @metasheet/core-backend run test --shard=\${{ matrix.shard }}/${total}\n`
  assert.deepEqual(coreSteps, [{ name: 'Run core-backend tests', run: sharded }, shardPassedStep, upload],
    'Each shard runs only the sharded suite, reports that it passed and uploads under its own name')
  const unitSteps = joined.jobs.unit.steps
  const smoke = unitSteps.findIndex(step => step.name === 'Run compiled YiDa bootstrap CLI smoke')
  assert.ok(smoke >= 0, 'Keep the compiled YiDa CLI smoke step')
  unitSteps.splice(smoke + 1, 0, { name: 'Run core-backend tests', run: 'pnpm --filter @metasheet/core-backend test\n' })

  const pluginSteps = stepsAfterSetup(doc, 'attendance-plugin-db', [...workspaceSetup, 90, 91, 97])
  assert.deepEqual(pluginSteps.pop(), resultUpload('attendance-plugin-db'))
  const pluginIndex = pluginSteps.findIndex(step => step.id === 'attendance-plugin-timezone-real-db-integration')
  assert.ok(pluginIndex >= 0, 'Keep the attendance plugin and timezone step')
  // Joined back, the steps of both legs look alike; only here is it visible on which runner (and PostgreSQL) each runs.
  assert.deepEqual(pluginSteps.map(step => step.name), [
    'Build web app',
    'Rehearse attendance QA self-service fixtures in a disposable database',
    'Prepare real attendance browser qualification',
    'Create isolated attendance timezone database',
    'Run attendance plugin and timezone integration tests',
    'Remove isolated attendance timezone database',
  ], 'The preparation and the cleanup of the plugin and timezone suites run in the job of those suites')
  const plugin = pluginSteps[pluginIndex]
  const sharedSteps = joined.jobs['attendance-db'].steps
  const sharedIndex = sharedSteps.findIndex(step => step.id === 'attendance-real-db-integration')
  assert.ok(sharedIndex >= 0, 'Keep the shared-database attendance step')
  const shared = sharedSteps[sharedIndex]
  assert.deepEqual({ ...plugin, run: '' }, {
    name: 'Run attendance plugin and timezone integration tests',
    id: 'attendance-plugin-timezone-real-db-integration',
    env: shared.env,
    run: '',
  }, 'Both attendance steps run unconditionally with the same environment')
  const reporter = '  --reporter=dot\n'
  const preamble = shared.run.slice(0, shared.run.indexOf('  tests/integration/'))
  assert.ok(shared.run.endsWith(reporter))
  assert.ok(plugin.run.startsWith(preamble + attendancePluginLine + reporter),
    'attendance-plugin.test.ts runs first and alone on the fresh database, as it always did')
  assert.equal(shared.run.split(attendancePluginLine).length, 1, 'attendance-plugin.test.ts must not run in both legs')
  assert.equal(shared.run.split(attendancePluginPredecessor).length, 2)
  shared.run = shared.run.replace(attendancePluginPredecessor, attendancePluginPredecessor + attendancePluginLine)
    + plugin.run.slice((preamble + attendancePluginLine + reporter).length)
  sharedSteps.splice(sharedIndex, 1, ...pluginSteps.slice(0, pluginIndex), shared, ...pluginSteps.slice(pluginIndex + 1))
  return joined
}

function assertParallelWorkflow(doc) {
  const metadata = Object.fromEntries(Object.entries(doc).filter(([key]) => key !== 'jobs'))
  assert.equal(digest(metadata), baseline.workflowMetadataSha256, 'Triggers, concurrency and workflow environment stay unchanged')
  assert.deepEqual(Object.keys(doc.jobs).sort(), [...REQUIRED_SUITES, 'test', ...Object.keys(baseline.otherJobs)].sort())
  for (const [id, hash] of Object.entries(baseline.otherJobs)) {
    // The LCOV repair updates only the optional coverage job. Keep the historical fixture intact.
    if (id === 'coverage') {
      assert.equal(digest(doc.jobs[id]), '7b3d54c399908ae5d28656dd5a0aeefa3c9715838aa8fcb925d5eed55bef7ad5',
        'coverage must run the V8 reporter, upload LCOV and publish a read-only job summary')
    } else {
      assert.equal(digest(doc.jobs[id]), hash, `${id} remains unchanged`)
    }
  }
  const joined = joinSplitLegs(doc)
  for (const suite of REQUIRED_SUITES) {
    const job = requiredSuiteJob(doc, suite)
    assert.equal(job['runs-on'], 'ubuntu-22.04', 'Keep the original isolated hosted VM')
    assert.deepEqual(Object.keys(job).sort(), [
      'runs-on', 'timeout-minutes', 'strategy', 'steps',
      ...(['contracts', 'permissions'].includes(suite) ? [] : ['needs']),
      ...(suite === 'runtime-db' ? ['services'] : []),
      ...(suite === SHARDED_SUITE ? ['outputs'] : []),
    ].sort(), 'Only the permission browser gate adds a job service, and only the shards report outputs')
    if (suite === 'runtime-db') {
      assert.deepEqual(job.services, { 'permission-browser-postgres': permissionBrowserDatabase },
        'Keep the permission browser PostgreSQL 16 service isolated on its dedicated loopback port')
    }
    if (suite in splitLegs) continue // compared below as part of the job it was split from
    const originals = baseline.steps.filter(step => step.jobs.includes(suite))
    const actual = joined.jobs[suite].steps
    if (suite === 'contracts') {
      assert.deepEqual(actual.splice(2, 1), [inventoryStep])
      const batchReuseIndex = actual.findIndex(step => step.id === batchConfigReuseContractsStep.id)
      assert.ok(batchReuseIndex >= 0, 'Keep the batch configuration reuse CI contract')
      assert.deepEqual(actual.splice(batchReuseIndex, 1), [batchConfigReuseContractsStep])
      assert.deepEqual(actual.splice(batchReuseIndex, 1), [commercialLicenseStep],
        'Keep the license CLI and open-core checks immediately after the batch reuse contract')
      const inventoryIndex = actual.findIndex(step => step.id === 'dingtalk-production-readiness-inventory-contract')
      assert.ok(inventoryIndex >= 0, 'Keep the original DingTalk production-readiness inventory step')
      assert.deepEqual(actual.splice(inventoryIndex + 1, 1), [closeoutContractsStep],
        'Keep the promoted DingTalk closeout contracts immediately after the inventory step')
      assert.deepEqual(actual.splice(inventoryIndex + 1, 1), [canaryExclusionConsistencyStep],
        'Keep the lifecycle canary exclusion consistency contract immediately after the closeout contracts step')
      const sourceLockIndex = actual.findIndex(step => step.name === 'Directory activation source-lock CI-wiring contract (required lane)')
      assert.ok(sourceLockIndex >= 0, 'Keep the original directory activation source-lock step')
      assert.deepEqual(actual.splice(sourceLockIndex + 1, 1), [directoryWiringContractsStep],
        'Keep the promoted directory CI-wiring contracts immediately after the source-lock step')
      assert.deepEqual(actual.splice(sourceLockIndex + 1, 1), [approvalRoutingWiringContractStep],
        'Keep the approval routing CI-wiring contract immediately after the directory CI-wiring contracts')
    }
    if (suite === 'approval-db') {
      const anchor = actual.findIndex(step => step.id === 'approval-real-db-integration')
      assert.ok(anchor > 0, 'Keep the connection disable barriers before the approval real-DB suite')
      assert.deepEqual(actual.splice(anchor - 1, 1), [{
        name: 'Verify directory connection disable barriers (synthetic real DB)',
        if: "matrix.node-version == '20.x'",
        env: { DATABASE_URL: 'postgresql://postgres@localhost:5432/metasheet_test', EXPECT_DB: '1' },
        run: ': "${DATABASE_URL:?DATABASE_URL required for connection disable barriers}"\npnpm --filter @metasheet/core-backend exec vitest run --config vitest.integration.config.ts tests/integration/directory-connection-disable.realdb.test.ts --reporter=verbose --reporter=json --outputFile.json=../../artifacts/approval-db/disable.json\nnode scripts/ops/vitest-zero-skip.mjs artifacts/approval-db/disable.json 1\n',
      }])
    }
    if (suite === 'multitable-db') {
      const occurrences = Object.values(doc.jobs).flatMap(job => job.steps ?? [])
        .filter(step => step.name === multitableMockedApiStep.name)
      assert.equal(occurrences.length, 1, 'The multitable mocked API step must appear exactly once across all jobs')
      const postgresIndex = actual.findIndex(step => step.name === 'Start Postgres')
      assert.ok(postgresIndex > 0, 'Keep the multitable PostgreSQL setup step')
      assert.deepEqual(actual[postgresIndex - 1], multitableMockedApiStep,
        'Run the exact multitable mocked API step immediately before PostgreSQL setup')
      actual.splice(postgresIndex - 1, 1)
    }
    if (suite === 'permissions') assert.deepEqual(actual.splice(-1), [permissionStep])
    if (suite === 'runtime-db') {
      const exportAnchor = actual.findIndex(step => step.id === 'elearning-v01-content-assessment-schema-gate')
      assert.ok(exportAnchor >= 0, 'Keep the migrated learning content gate')
      assert.deepEqual(actual.splice(exportAnchor + 1, 1), [assignmentResultExportStep],
        'Keep the three assignment result suites and zero-skip check after the learning content gate')
      const laneIndex = actual.findIndex(step => step.id === 'external-system-delete-bind-lock-protocol-real-db')
      assert.ok(laneIndex >= 0, 'Keep the original external-system / YiDa real-DB lane')
      assert.deepEqual(actual.splice(laneIndex + 1, 1), [syntheticPreviewRealDbStep],
        'Keep the synthetic integration preview real-DB step immediately after the original lane')
    }
    if (suite === 'unit') {
      const installLogIndex = actual.findIndex(step => step.name === 'Upload install log on failure')
      assert.ok(installLogIndex >= 0, 'Keep the unit install log step')
      assert.deepEqual(actual.splice(installLogIndex + 1, 1), [phase5CacheStep],
        'Run both Phase 5 contracts immediately after the install log step')
      const lintIndex = actual.findIndex(step => step.name === 'Run linting')
      assert.ok(lintIndex >= 0, 'Keep the original lint step')
      assert.deepEqual(actual.splice(lintIndex + 1, 1), [directoryClientLintStep],
        'Keep the additional configured DingTalk client lint immediately after the original lint')
    }
    if (suite === 'runtime-db') {
      const anchor = actual.findIndex(step => step.id === 'tasks-auth-gate')
      assert.ok(anchor >= 0, 'Keep the tasks auth gate step')
      assert.equal(actual.filter(step => step.id === permissionLifecycleStep.id).length, 1,
        'Permission lifecycle real-DB gate must run exactly once')
      assert.equal(actual[anchor + 1] && actual[anchor + 1].id, permissionLifecycleStep.id,
        'Keep the permission lifecycle gate immediately after the tasks auth gate')
      assert.deepEqual(actual.splice(anchor + 1, 1), [permissionLifecycleStep])
      const browserAnchor = actual.findIndex(step => step.id === 'stock-preparation-yida-owner-browser-install')
      assert.ok(browserAnchor >= 0, 'Keep Chromium installation before browser acceptance')
      assert.equal(actual.filter(step => step.id === permissionBrowserStep.id).length, 1,
        'Permission browser real-DB gate must run exactly once')
      assert.deepEqual(actual.splice(browserAnchor + 1, 1), [permissionBrowserStep])
    }
    if (!['contracts', 'permissions', 'unit'].includes(suite)) {
      assert.deepEqual(actual.splice(-1), [resultUpload(suite)])
    }
    for (const step of actual) {
      if (suite === 'contracts' && step.id === 'integration-guard-contract') {
        // Normalize only the reviewed floor change for comparison with the frozen serial step.
        const reviewed = '\nMIN_CONTRACT_TESTS=67\n'
        assert.equal(step.run.split(reviewed).length - 1, 1, 'Require the reviewed Integration Guard floor exactly once')
        step.run = step.run.replace(reviewed, '\nMIN_CONTRACT_TESTS=62\n')
      }
      if (suite === 'unit' && step.name === 'Run elearning V0.1 unit canaries') {
        const addition = '  tests/unit/elearning-gradebook-routes.test.ts \\\n'
        const predecessor = '  tests/unit/elearning-manual-grading-migration-contract.test.ts \\\n'
        assert.equal(step.run.split(addition).length - 1, 1, 'Gradebook routes must run exactly once')
        assert.ok(step.run.includes(predecessor + addition), 'Keep gradebook routes in the required elearning unit step')
        step.run = step.run.replace(addition, '')
        const onboarding = '  tests/unit/elearning-onboarding-inbox.test.ts \\\n'
        const afterMedia = '  tests/unit/elearning-media-validation.test.ts \\\n'
        assert.equal(step.run.split(onboarding).length - 1, 1, 'Onboarding inbox must run exactly once')
        assert.ok(step.run.includes(afterMedia + onboarding), 'Keep onboarding inbox in the required elearning unit step')
        step.run = step.run.replace(onboarding, '')
      }
      if (suite === 'unit' && step.name === 'Run attendance work-date resolver W2 unit') {
        const addition = '  tests/unit/attendance-overnight-preview.test.ts \\\n'
        const predecessor = '  tests/unit/attendance-live-punch-work-date.test.ts \\\n'
        assert.equal(step.run.split(addition).length - 1, 1, 'Overnight preview suite must run exactly once')
        assert.ok(step.run.includes(predecessor + addition), 'Keep the overnight preview suite in the required work-date step')
        step.run = step.run.replace(addition, '')
      }
      if (suite === 'unit' && step.name === 'Run scripts/ops/__tests__ node:test suites') {
        // Batch-refresh step 5 PR-9 (register R-77 ⑧): the two scheduled-pull subtests for `review_pending` move the
        // EXACT ops subtest count 138 -> 140. Only that number changed; the frozen original command is otherwise
        // preserved byte-for-byte. 批次标识 BI-2 (register R-65): the two scheduled-pull install-skip subtests and the eight
        // install-client subtests move it 140 -> 150. The P3 counts suite moves it 150 -> 151. The on-prem network
        // self-check suite (#6868; 7 per shell runner x bash/pwsh-7/PowerShell-5.1 + 5 file-level pins) moves it 151 -> 177;
        // its review fixes (request-id attribution, anonymous check 5 WARN, health redirect, [::1] self-test; 12 per
        // shell runner + the same 5 pins) move it 177 -> 192. The #7087 review fixes (strict check 5:
        // HTTP 200 / replaced X-Request-ID / padded body / rejected token; 16 per shell runner + 6 pins
        // with the sign-off doc pin) move it 192 -> 205. Whole-envelope check 5 (top-level-only code and
        // invalid JSON fail; 17 per shell runner + 6 pins) moves it 205 -> 208. Exact server 404 bytes (broken
        // UTF-8 and a different message fail; 18 per shell runner + 6 pins) moves it 208 -> 211.
        const reviewed = '\nEXPECTED_OPS_TESTS_COUNT=212\n'
        assert.equal(step.run.split(reviewed).length - 1, 1, 'The scripts/ops subtest count must be the reviewed exact count, once')
        step.run = step.run.replace(reviewed, '\nEXPECTED_OPS_TESTS_COUNT=138\n')
      }
      if (suite === 'approval-db' && step.id === 'approval-real-db-integration') {
        const openIdReview = '  tests/integration/dingtalk-openid-review.db.test.ts \\\n'
        assert.equal(step.run.split(openIdReview).length - 1, 1, 'The full OpenID review suite must run exactly once')
        const approvalTail = openIdReview + '  --reporter=dot --reporter=json --outputFile.json=../../artifacts/approval-db/integration.json\nnode scripts/ops/vitest-zero-skip.mjs artifacts/approval-db/integration.json 241\nnode scripts/ops/api-token-issuance-report.mjs artifacts/approval-db/integration.json\n'
        assert.ok(step.run.endsWith(approvalTail), 'Keep the approval report, zero-skip and issuance checks together')
        step.run = step.run.replace(approvalTail, '  --reporter=dot\n')
        // Explicit additive suite: preserve the frozen original command byte-for-byte.
        const addition = '  tests/integration/directory-controlled-handover.db.test.ts \\\n'
        const intakeAddition = '  tests/integration/directory-single-member-intake.db.test.ts \\\n'
        const comparisonAddition = '  tests/integration/directory-member-comparison.db.test.ts \\\n'
        const predecessor = '  tests/integration/directory-org-transfer-source-freeze.db.test.ts \\\n'
        assert.equal(step.run.split(addition).length - 1, 1, 'Handover DB suite must run exactly once')
        assert.ok(step.run.includes(predecessor + addition), 'Keep the new whole-file suite at its reviewed position')
        const repairAddition = '  tests/integration/dingtalk-login-repair.db.test.ts \\\n'
        assert.equal(step.run.split(repairAddition).length - 1, 1, 'Login repair DB suite must run exactly once')
        assert.equal(step.run.split(intakeAddition).length - 1, 1, 'Single-member intake DB suite must run exactly once')
        assert.equal(step.run.split(comparisonAddition).length - 1, 1, 'Member comparison DB suite must run exactly once')
        assert.ok(step.run.includes(addition + intakeAddition + comparisonAddition + repairAddition), 'Keep the intake, comparison and repair suites at their reviewed positions')
        const privilegeAddition = '  tests/integration/security-action-privilege.db.test.ts \\\n'
        assert.equal(step.run.split(privilegeAddition).length - 1, 1, 'Privilege classification DB suite must run exactly once')
        assert.ok(step.run.includes(repairAddition + privilegeAddition), 'Keep the privilege classification suite at its reviewed position')
        const intentAddition = '  tests/integration/directory-unbind-intent-persistence.db.test.ts \\\n'
        assert.equal(step.run.split(intentAddition).length - 1, 1, 'Directory link intent DB suite must run exactly once')
        assert.ok(step.run.includes(repairAddition + privilegeAddition + intentAddition), 'Keep the directory link intent suite right after the privilege classification suite')
        const membershipGateAddition = '  tests/integration/directory-sync-membership-local-account-gate.db.test.ts \\\n'
        assert.equal(step.run.split(membershipGateAddition).length - 1, 1, 'Sync membership local-account gate DB suite must run exactly once')
        assert.ok(step.run.includes(repairAddition + privilegeAddition + intentAddition + membershipGateAddition), 'Keep the sync membership gate suite right after the directory link intent suite')
        const proofAddition = '  tests/integration/security-action-proof.db.test.ts \\\n'
        assert.equal(step.run.split(proofAddition).length - 1, 1, 'Action proof DB suite must run exactly once')
        assert.ok(step.run.includes(repairAddition + privilegeAddition + intentAddition + membershipGateAddition + proofAddition), 'Keep the action proof suite right after the sync membership gate suite')
        const goldenParityAddition = '  tests/integration/directory-adapter-golden-parity.db.test.ts \\\n'
        assert.equal(step.run.split(goldenParityAddition).length - 1, 1, 'Directory sync characterization DB suite must run exactly once')
        assert.ok(step.run.includes(proofAddition + goldenParityAddition), 'Keep the directory sync characterization suite right after the action proof suite')
        const capabilitiesAddition = '  tests/integration/directory-integration-capabilities.db.test.ts \\\n'
        assert.equal(step.run.split(capabilitiesAddition).length - 1, 1, 'Directory integration capabilities DB suite must run exactly once')
        const providerSchemaAddition = '  tests/integration/directory-deprovision-effect-provider-schema.db.test.ts \\\n'
        assert.equal(step.run.split(providerSchemaAddition).length - 1, 1, 'Deprovision effect provider schema DB suite must run exactly once')
        assert.ok(step.run.includes(capabilitiesAddition + providerSchemaAddition), 'Keep the deprovision effect provider schema suite right after the directory integration capabilities suite')
        const capabilityResolveAddition = '  tests/integration/directory-integration-capability-resolve.db.test.ts \\\n'
        assert.equal(step.run.split(capabilityResolveAddition).length - 1, 1, 'Directory integration capability resolver DB suite must run exactly once')
        assert.ok(step.run.includes(goldenParityAddition + capabilityResolveAddition + capabilitiesAddition), 'Keep the capability resolver suite between the directory sync characterization suite and the directory integration capabilities suite')
        // Exactly once, at any position in this step: no neighbour is asserted, so a later addition
        // next to it does not have to change this check.
        const capabilitiesPatchAddition = '  tests/integration/directory-integration-capabilities-patch.db.test.ts \\\n'
        assert.equal(step.run.split(capabilitiesPatchAddition).length - 1, 1, 'Directory integration capability PATCH DB suite must run exactly once')
        const providerEvidenceAddition = '  tests/integration/directory-deprovision-provider-evidence.db.test.ts \\\n'
        assert.equal(step.run.split(providerEvidenceAddition).length - 1, 1, 'Deprovision provider evidence DB suite must run exactly once')
        assert.ok(step.run.includes(providerSchemaAddition + providerEvidenceAddition), 'Keep the deprovision provider evidence suite right after the provider schema suite')
        const deferAddition = '  tests/integration/attendance-notification-defer.db.test.ts \\\n'
        assert.equal(step.run.split(deferAddition).length - 1, 1, 'Delivery deferral DB suite must run exactly once')
        assert.ok(step.run.includes(providerEvidenceAddition + deferAddition), 'Keep the delivery deferral suite right after the deprovision provider evidence suite')
        const departureVouchingAddition = '  tests/integration/directory-departure-vouching.db.test.ts \\\n'
        assert.equal(step.run.split(departureVouchingAddition).length - 1, 1, 'Departure vouching DB suite must run exactly once')
        assert.ok(step.run.includes(deferAddition + departureVouchingAddition), 'Keep the departure vouching suite right after the delivery deferral suite')
        const feishuSmokeAddition = '  tests/integration/feishu-mock-harness-smoke.db.test.ts \\\n'
        assert.equal(step.run.split(feishuSmokeAddition).length - 1, 1, 'Feishu mock harness smoke DB suite must run exactly once')
        assert.ok(step.run.includes(departureVouchingAddition + feishuSmokeAddition), 'Keep the Feishu mock harness smoke suite right after the departure vouching suite')
        const lifecycleHistoryAddition = '  tests/integration/directory-integration-lifecycle-history-readable.db.test.ts \\\n'
        assert.equal(step.run.split(lifecycleHistoryAddition).length - 1, 1, 'Directory integration lifecycle history DB suite must run exactly once')
        const notificationEndpointsAddition = '  tests/integration/notification-endpoints-preferences.db.test.ts \\\n'
        assert.equal(step.run.split(notificationEndpointsAddition).length - 1, 1, 'User notification endpoints and preferences DB suite must run exactly once')
        assert.ok(step.run.includes(lifecycleHistoryAddition + notificationEndpointsAddition), 'Keep the user notification endpoints and preferences suite right after the directory integration lifecycle history suite')
        const sessionTokenInviteAddition = '  tests/integration/session-token-invite-lifecycle.db.test.ts \\\n'
        assert.equal(step.run.split(sessionTokenInviteAddition).length - 1, 1, 'Session token and invite lifecycle DB suite must run exactly once')
        assert.ok(step.run.includes(notificationEndpointsAddition + sessionTokenInviteAddition), 'Keep the session token and invite lifecycle suite right after the user notification endpoints and preferences suite')
        const routingPolicyRequiredDbAddition = '  tests/integration/approval-routing-policy-required.db.test.ts \\\n'
        assert.equal(step.run.split(routingPolicyRequiredDbAddition).length - 1, 1, 'Approval routing policy-required DB suite must run exactly once')
        assert.ok(step.run.includes(sessionTokenInviteAddition + routingPolicyRequiredDbAddition), 'Keep the approval routing policy-required DB suite right after the session token and invite lifecycle suite')
        const routingPolicyRequiredApiAddition = '  tests/integration/approval-routing-policy-required.api.test.ts \\\n'
        assert.equal(step.run.split(routingPolicyRequiredApiAddition).length - 1, 1, 'Approval routing policy-required API suite must run exactly once')
        assert.ok(step.run.includes(routingPolicyRequiredDbAddition + routingPolicyRequiredApiAddition), 'Keep the approval routing policy-required API suite right after its DB suite')
        const authzSerializationAddition = '  tests/integration/authorization-input-serialization.db.test.ts \\\n'
        assert.equal(step.run.split(authzSerializationAddition).length - 1, 1, 'Authorization-input serialization DB suite must run exactly once')
        assert.ok(step.run.includes(routingPolicyRequiredApiAddition + authzSerializationAddition), 'Keep the authorization-input serialization suite right after the approval routing policy-required API suite')
        const authzCensusAddition = '  tests/integration/authorization-input-census.db.test.ts \\\n'
        assert.equal(step.run.split(authzCensusAddition).length - 1, 1, 'Authorization-input census DB suite must run exactly once')
        assert.ok(step.run.includes(authzSerializationAddition + authzCensusAddition), 'Keep the authorization-input census suite right after the serialization suite')
        const pullSourceGateAddition = '  tests/integration/directory-pull-source-gate.db.test.ts \\\n'
        assert.equal(step.run.split(pullSourceGateAddition).length - 1, 1, 'Pull-source write gate DB suite must run exactly once')
        assert.ok(step.run.includes(authzCensusAddition + pullSourceGateAddition), 'Keep the pull-source write gate DB suite right after the authorization-input census suite')
        const attendanceTemplateRuntimeAddition = '  tests/integration/attendance-role-template-runtime.db.test.ts \\\n'
        assert.equal(step.run.split(attendanceTemplateRuntimeAddition).length - 1, 1, 'Attendance template runtime DB suite must run exactly once')
        assert.ok(step.run.includes(pullSourceGateAddition + attendanceTemplateRuntimeAddition), 'Keep the attendance template runtime DB suite right after the pull-source write gate suite')
        // D21 authorization version protocol (slice Y5a): trigger coverage matrix, barrier and deadlock
        // cases against real Postgres, whole file, right after the last strict-login suite (the end of main's chain at df83192d9: pull-source gate -> attendance template runtime -> writer suites -> grant suites, #6938/#6939).
        const authzVersionAddition = '  tests/integration/authz-version-protocol.db.test.ts \\\n'
        assert.equal(step.run.split(authzVersionAddition).length - 1, 1, 'Authorization version protocol DB suite must run exactly once')
        assert.ok(step.run.includes('  tests/integration/strict-dingtalk-entry.db.test.ts \\\n' + authzVersionAddition), 'Keep the authorization version protocol suite right after the strict DingTalk entry DB suite')
        const notificationSendAddition = '  tests/integration/notification-verification-test-send.db.test.ts \\\n'
        assert.equal(step.run.split(notificationSendAddition).length - 1, 1, 'Notification verification and test-send DB suite must run exactly once')
        assert.ok(step.run.includes(attendanceTemplateRuntimeAddition + notificationSendAddition), 'Keep the notification sender suite after the current additive chain tail')
        const notificationVerificationProductionAddition = '  tests/integration/notification-verification-production.db.test.ts \\\n'
        assert.equal(step.run.split(notificationVerificationProductionAddition).length - 1, 1, 'Notification production DB suite must run exactly once')
        assert.ok(step.run.includes(notificationSendAddition + notificationVerificationProductionAddition), 'Keep the notification production suite after its registered predecessor')
        const notificationCapabilityProductionAddition = '  tests/integration/notification-capability-production.db.test.ts \\\n'
        assert.equal(step.run.split(notificationCapabilityProductionAddition).length - 1, 1, 'Notification production DB suite must run exactly once')
        assert.ok(step.run.includes(notificationVerificationProductionAddition + notificationCapabilityProductionAddition), 'Keep the notification production suite after its registered predecessor')
        const approvalPersonalNoticesAddition = '  tests/integration/approval-personal-notices.db.test.ts \\\n'
        assert.equal(step.run.split(approvalPersonalNoticesAddition).length - 1, 1, 'Approval personal notices DB suite must run exactly once')
        assert.ok(step.run.includes(notificationCapabilityProductionAddition + approvalPersonalNoticesAddition), 'Keep the approval personal notices suite after its registered predecessor')
        step.run = step.run.replace(addition, '')
        step.run = step.run.replace(intakeAddition, '')
        step.run = step.run.replace(comparisonAddition, '')
        step.run = step.run.replace(repairAddition, '')
        step.run = step.run.replace(privilegeAddition, '')
        step.run = step.run.replace(intentAddition, '')
        step.run = step.run.replace(membershipGateAddition, '')
        step.run = step.run.replace(proofAddition, '')
        step.run = step.run.replace(goldenParityAddition, '')
        step.run = step.run.replace(feishuSmokeAddition, '')
        step.run = step.run.replace(capabilitiesAddition, '')
        step.run = step.run.replace(capabilityResolveAddition, '')
        step.run = step.run.replace(capabilitiesPatchAddition, '')
        step.run = step.run.replace(providerSchemaAddition, '')
        step.run = step.run.replace(providerEvidenceAddition, '')
        step.run = step.run.replace(deferAddition, '')
        step.run = step.run.replace(departureVouchingAddition, '')
        step.run = step.run.replace(lifecycleHistoryAddition, '')
        step.run = step.run.replace(notificationEndpointsAddition, '')
        step.run = step.run.replace(sessionTokenInviteAddition, '')
        step.run = step.run.replace(routingPolicyRequiredDbAddition, '')
        step.run = step.run.replace(routingPolicyRequiredApiAddition, '')
        step.run = step.run.replace(authzSerializationAddition, '')
        step.run = step.run.replace(authzCensusAddition, '')
        step.run = step.run.replace(pullSourceGateAddition, '')
        step.run = step.run.replace(authzVersionAddition, '')
        step.run = step.run.replace(attendanceTemplateRuntimeAddition, '')
        step.run = step.run.replace(notificationSendAddition, '')
        step.run = step.run.replace(notificationVerificationProductionAddition, '')
        step.run = step.run.replace(notificationCapabilityProductionAddition, '')
        step.run = step.run.replace(approvalPersonalNoticesAddition, '')
        const directPermissionAddition = '  tests/integration/direct-permission-writers.db.test.ts \\\n'
        assert.equal(step.run.split(directPermissionAddition).length - 1, 1, 'Direct permission writer DB suite must run exactly once')
        assert.ok(step.run.includes(directPermissionAddition), 'Keep the direct permission writer whole-file suite')
        step.run = step.run.replace(directPermissionAddition, '')
        // This whole-file proof requires zero existing sign-in administrators.
        // Run it on the freshly migrated database before any shared fixture can seed users.
        const unassignFirst = 'pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run \\\n  tests/integration/platform-role-unassign-transaction.db.test.ts \\\n  --reporter=verbose --reporter=json --outputFile.json=../../artifacts/approval-db/unassign.json\nnode scripts/ops/vitest-zero-skip.mjs artifacts/approval-db/unassign.json 1\n'
        const requireApprovalDb = ': "${DATABASE_URL:?DATABASE_URL is required for approval real-DB integration}"\n'
        assert.ok(step.run.startsWith(requireApprovalDb + unassignFirst), 'Run the last-admin proof first with no sibling fixtures')
        step.run = step.run.replace(unassignFirst, '')
        const writerAdditions = [
          'tests/integration/platform-role-assign-transaction.db.test.ts',
          'tests/integration/attendance-role-writers-transaction.db.test.ts',
          'tests/integration/delegated-scope-writers-transaction.db.test.ts',
          'tests/integration/platform-namespace-admission-transaction.db.test.ts',
          'tests/integration/platform-namespace-admission-bulk-transaction.db.test.ts',
          'tests/integration/legacy-permission-revoke-transaction.db.test.ts',
          'tests/integration/role-delegation-namespace-admission-transaction.db.test.ts',
          'tests/integration/admin-user-batch-birth-transaction.db.test.ts',
          'tests/integration/admin-user-single-birth-transaction.db.test.ts',
        ].map(file => '  ' + file + ' \\\n')
        assert.ok(step.run.includes(writerAdditions.join('')), 'Keep the writer suites together in the reviewed order')
        const grantLines = grantDbFiles.map(file => `  ${file} \\\n`)
        assert.ok(step.run.includes(writerAdditions.join('') + grantLines.join('')), 'Keep the grant suites together immediately after the writer suites')
        for (const line of grantLines) {
          assert.equal(step.run.split(line).length - 1, 1, 'Each grant suite must run exactly once')
          step.run = step.run.replace(line, '')
        }
        for (const addition of writerAdditions) {
          assert.equal(step.run.split(addition).length - 1, 1, 'Each writer DB suite must run exactly once')
          step.run = step.run.replace(addition, '')
        }
      }
      if (suite === 'multitable-db' && step.id === 'multitable-real-db-integration') {
        const reviewedPredecessor = '  tests/integration/stock-preparation-fieldperm-write-gate-realdb.test.ts \\\n'
        const reviewedSuite = '  tests/integration/stock-preparation-row-handoffs.db.test.ts \\\n'
        const flowSuite = '  tests/integration/stock-preparation-handoff-flow.db.test.ts \\\n'
        const migrationSuite = '  tests/integration/stock-preparation-row-handoff-migration.db.test.ts \\\n'
        const requestApprovalSuite = '  tests/integration/stock-preparation-request-record-approval.db.test.ts \\\n'
        assert.equal(step.run.split(reviewedSuite).length - 1, 1, 'Run stock-preparation-row-handoffs.db.test.ts once')
        assert.equal(step.run.split(flowSuite).length - 1, 1, 'Run the native handoff flow proof once')
        assert.equal(step.run.split(migrationSuite).length - 1, 1, 'Run the handoff rollback case once')
        assert.equal(step.run.split(requestApprovalSuite).length - 1, 1, 'Run the request record approval proof once')
        assert.ok(step.run.includes(reviewedPredecessor + reviewedSuite + flowSuite + migrationSuite + requestApprovalSuite), 'Keep the stock preparation handoff proofs together in the migrated database lane')
        const genericBatchSuites = [
          'tests/integration/multitable-batch-push.db.test.ts',
          'tests/integration/multitable-batch-migration.db.test.ts',
          'tests/integration/multitable-batch-config-proposals.db.test.ts',
          'tests/integration/multitable-batch-config-reuse.db.test.ts',
          'tests/integration/multitable-batch-config-locks.db.test.ts',
          'tests/integration/multitable-batch-workflow-links.db.test.ts',
          'tests/integration/multitable-automation-batch.db.test.ts',
        ].map(file => '  ' + file + ' \\\n')
        assert.ok(step.run.includes(requestApprovalSuite + genericBatchSuites.join('')), 'Run generic batch behavior and migration proofs in the migrated database lane')
        for (const addition of genericBatchSuites) {
          assert.equal(step.run.split(addition).length - 1, 1, 'Run each generic batch proof exactly once')
          step.run = step.run.replace(addition, '')
        }
        step.run = step.run.replace(reviewedSuite, '').replace(flowSuite, '').replace(migrationSuite, '').replace(requestApprovalSuite, '')
        // R-69 1b-ii (job lease): explicit additive suite — preserve the frozen original command byte-for-byte.
        const predecessor = '  tests/integration/multitable-automation-outbound-intent-realdb.test.ts \\\n'
        const leaseAddition = '  tests/integration/multitable-automation-job-lease-realdb.test.ts \\\n'
        assert.equal(step.run.split(leaseAddition).length - 1, 1, 'Job-lease real-DB suite must run exactly once')
        assert.ok(step.run.includes(predecessor + leaseAddition), 'Keep the job-lease suite right after the outbound-intent suite')
        // R-69 1b-ii (action + executor): the run_integration_job real-DB suite, right after the job-lease suite.
        const runJobAddition = '  tests/integration/multitable-automation-run-integration-job-realdb.test.ts \\\n'
        assert.equal(step.run.split(runJobAddition).length - 1, 1, 'run_integration_job real-DB suite must run exactly once')
        assert.ok(step.run.includes(leaseAddition + runJobAddition), 'Keep the run_integration_job suite right after the job-lease suite')
        // iPaaS S3-a1: the call_connection real-DB suite, right after the run_integration_job suite.
        const callConnectionAddition = '  tests/integration/multitable-automation-call-connection-realdb.test.ts \\\n'
        assert.equal(step.run.split(callConnectionAddition).length - 1, 1, 'call_connection real-DB suite must run exactly once')
        assert.ok(step.run.includes(runJobAddition + callConnectionAddition), 'Keep the call_connection suite right after the run_integration_job suite')
        // iPaaS C3: the shared data source real-DB suite, right after the data-source re-seal suite.
        const sharedTargetAddition = '  tests/integration/data-source-shared-target-realdb.test.ts \\\n'
        const sharedTargetPredecessor = '  tests/integration/data-source-reseal-load-failed-realdb.test.ts \\\n'
        assert.equal(step.run.split(sharedTargetAddition).length - 1, 1, 'shared data source real-DB suite must run exactly once')
        assert.ok(step.run.includes(sharedTargetPredecessor + sharedTargetAddition), 'Keep the shared data source suite right after the re-seal suite')
        // iPaaS end to end (real plugin port, shared connection, schedule, write-back), right after the call_connection suite.
        const ipaasChainAddition = '  tests/integration/multitable-automation-ipaas-chain-realdb.test.ts \\\n'
        assert.equal(step.run.split(ipaasChainAddition).length - 1, 1, 'iPaaS chain real-DB suite must run exactly once')
        assert.ok(step.run.includes(callConnectionAddition + ipaasChainAddition), 'Keep the iPaaS chain suite right after the call_connection suite')
        step.run = step.run.replace(leaseAddition, '').replace(runJobAddition, '').replace(callConnectionAddition, '').replace(sharedTargetAddition, '').replace(ipaasChainAddition, '')
      }
      if (suite === 'runtime-db' && step.id === lockProtocolStepId) {
        const rotation = '  tests/integration/yida-credential-rotation-realdb.test.ts \\\n'
        const tail = `  --reporter=verbose${lockProtocolJsonReporter}\n${lockProtocolZeroSkipLine}`
        assert.equal(step.run.split(rotation).length - 1, 1, 'Run the credential rotation real-DB suite exactly once')
        assert.ok(step.run.endsWith(rotation + tail), 'Keep the rotation suite last in the lock-protocol file list')
        step.run = step.run.replace(rotation, '')
        assert.equal(step.run.split(lockProtocolJsonReporter).length - 1, 1, 'The lock-protocol JSON reporter must appear exactly once')
        assert.equal(step.run.split(lockProtocolZeroSkipLine).length - 1, 1, 'The lock-protocol zero-skip check must run exactly once')
        assert.ok(step.run.endsWith(tail), 'Keep the JSON reporter right after --reporter=verbose and the zero-skip check as the last line')
        step.run = step.run.replace(lockProtocolJsonReporter, '').replace(lockProtocolZeroSkipLine, '')
        assert.equal(step.run.split(lockProtocolWritebackAddition).length - 1, 1, 'The issue-confirm write-back real-DB suite must run exactly once')
        assert.ok(step.run.includes(lockProtocolWritebackPredecessor + lockProtocolWritebackAddition), 'Keep the issue-confirm write-back suite right after the delivery-runner suite')
        step.run = step.run.replace(lockProtocolWritebackAddition, '')
      }
      if (suite === 'multitable-db' && step.id === 'multitable-real-db-integration') {
        // Explicit additive suite: preserve the frozen original command byte-for-byte.
        const deliveryAddition = '  tests/integration/notification-delivery-result.db.test.ts \\\n'
        const deliveryPredecessor = '  tests/integration/multitable-automation-outbound-intent-realdb.test.ts \\\n'
        assert.equal(step.run.split(deliveryAddition).length - 1, 1, 'Delivery-result DB suite must run exactly once')
        assert.ok(step.run.includes(deliveryPredecessor + deliveryAddition), 'Keep the delivery-result suite at its reviewed position')
        step.run = step.run.replace(deliveryAddition, '')
        const sheetReadAddition = '  tests/integration/plugin-sheet-read-authority-realdb.test.ts \\\n'
        const sheetReadPredecessor = '  tests/integration/multitable-webhook-scoping-realdb.test.ts \\\n'
        assert.equal(step.run.split(sheetReadAddition).length - 1, 1, 'Run the plugin sheet suite exactly once')
        assert.ok(step.run.includes(sheetReadPredecessor + sheetReadAddition), 'Keep the plugin sheet suite after webhook scoping')
        step.run = step.run.replace(sheetReadAddition, '')
        // View configuration enforcement (owner decision 2026-12-24): explicit additive suite, whole-file, right
        // after the management-surface 403 matrix it extends.
        const viewConfigAddition = '  tests/integration/multitable-view-config-enforcement-realdb.test.ts \\\n'
        const viewConfigPredecessor = '  tests/integration/multitable-permmatrix-b3-mgmt-403-matrix-realdb.test.ts \\\n'
        assert.equal(step.run.split(viewConfigAddition).length - 1, 1, 'View configuration enforcement real-DB suite must run exactly once')
        assert.ok(step.run.includes(viewConfigPredecessor + viewConfigAddition), 'Keep the view configuration enforcement suite right after the management-surface 403 matrix')
        step.run = step.run.replace(viewConfigAddition, '')
      }
      if (suite === 'attendance-db' && step.id === 'attendance-real-db-integration') {
        // Explicit additive suite (attendance approval center access): asserted once at its reviewed position,
        // then stripped so the frozen original command is still compared byte-for-byte.
        const accessAddition = '  tests/integration/attendance-approval-center-access.db.test.ts \\\n'
        const accessPredecessor = '  tests/integration/attendance-live-punch-order.db.test.ts \\\n'
        assert.equal(step.run.split(accessAddition).length - 1, 1, 'Attendance approval center access DB suite must run exactly once')
        assert.ok(step.run.includes(accessPredecessor + accessAddition), 'Keep the attendance approval center access suite right after the live punch order suite')
        step.run = step.run.replace(accessAddition, '')
      }
      if (suite === 'attendance-db' && step.id === 'attendance-real-db-integration') {
        const reviewedPredecessor = '  tests/integration/attendance-online-punch-replay.db.test.ts \\\n'
        const reviewedSuite = '  tests/integration/attendance-approval-todo.db.test.ts \\\n'
        assert.equal(step.run.split(reviewedSuite).length - 1, 1, 'Run attendance-approval-todo.db.test.ts once')
        assert.ok(step.run.includes(reviewedPredecessor + reviewedSuite), 'Keep the suite next to its prerequisite in the real database lane')
        step.run = step.run.replace(reviewedSuite, '')
        // AOI-0 (attendance org isolation): explicit additive suite. The session-org shadow v2 real-DB suite runs
        // whole-file right after the shadow v1 suite whose table v2 stops writing; the frozen original command is
        // otherwise preserved byte-for-byte.
        const sessionOrgShadowPredecessor = '  tests/integration/attendance-org-resolution-shadow.db.test.ts \\\n'
        const sessionOrgShadowAddition = '  tests/integration/attendance-session-org-shadow.db.test.ts \\\n'
        assert.equal(step.run.split(sessionOrgShadowAddition).length - 1, 1, 'Session-org shadow v2 DB suite must run exactly once')
        assert.ok(step.run.includes(sessionOrgShadowPredecessor + sessionOrgShadowAddition), 'Keep the session-org shadow v2 suite right after the shadow v1 suite')
        const selfServiceAddition = '  tests/integration/attendance-self-service-session-org.db.test.ts \\\n'
        assert.equal(step.run.split(selfServiceAddition).length - 1, 1, 'Self-service session-org DB suite must run exactly once')
        assert.ok(step.run.includes(sessionOrgShadowAddition + selfServiceAddition), 'Keep the self-service suite right after shadow v2')
        const reportAddition = '  tests/integration/attendance-report-session-org.db.test.ts \\\n'
        assert.equal(step.run.split(reportAddition).length - 1, 1, 'Report session-org DB suite must run exactly once')
        assert.ok(step.run.includes(selfServiceAddition + reportAddition), 'Keep the report suite right after self-service')
        const adminConfigAddition = '  tests/integration/attendance-admin-config-session-org.db.test.ts \\\n'
        assert.equal(step.run.split(adminConfigAddition).length - 1, 1, 'Admin config session-org DB suite must run exactly once')
        assert.ok(step.run.includes(reportAddition + adminConfigAddition), 'Keep the admin config suite right after report')
        const cancelRoundDecisionAddition = '  tests/integration/attendance-cancel-round-decision-session-org.db.test.ts \\\n'
        assert.equal(step.run.split(cancelRoundDecisionAddition).length - 1, 1, 'Cancel-round decision session-org DB suite must run exactly once')
        assert.ok(step.run.includes(adminConfigAddition + cancelRoundDecisionAddition), 'Keep the cancel-round decision suite right after admin config')
        // AOI-13 (attendance org isolation): explicit additive suite. The mirror read fence real-DB suite runs
        // whole-file right after the cancel-round decision suite; the frozen original command is otherwise preserved
        // byte-for-byte.
        const mirrorFenceAddition = '  tests/integration/attendance-mirror-fence-session-org.db.test.ts \\\n'
        assert.equal(step.run.split(mirrorFenceAddition).length - 1, 1, 'Mirror fence session-org DB suite must run exactly once')
        assert.ok(step.run.includes(cancelRoundDecisionAddition + mirrorFenceAddition), 'Keep the mirror fence suite right after cancel-round decision')
        step.run = step.run.replace(mirrorFenceAddition, '')
        step.run = step.run.replace(cancelRoundDecisionAddition, '')
        step.run = step.run.replace(adminConfigAddition, '')
        step.run = step.run.replace(reportAddition, '')
        step.run = step.run.replace(selfServiceAddition, '')
        step.run = step.run.replace(sessionOrgShadowAddition, '')
        // Timezone display browser suite: explicit additive suite. It runs whole-file in the attendance timezone
        // command right after the multi-timezone browser suite it was split from; the frozen original command is
        // otherwise preserved byte-for-byte.
        const timezoneDisplayPredecessor = '  tests/integration/attendance-multitimezone-browser.db.test.ts \\\n'
        const timezoneDisplayAddition = '  tests/integration/attendance-timezone-display-browser.db.test.ts \\\n'
        assert.equal(step.run.split(timezoneDisplayAddition).length - 1, 1, 'Timezone display browser DB suite must run exactly once')
        assert.ok(step.run.includes(timezoneDisplayPredecessor + timezoneDisplayAddition), 'Keep the timezone display browser suite right after the multi-timezone browser suite')
        step.run = step.run.replace(timezoneDisplayAddition, '')
      }
      if (suite !== 'unit' && step.name === 'Upload install log on failure') {
        assert.equal(step.with.name, `install-log-${nodeMatrix}-${suite}`)
        step.with.name = `install-log-${nodeMatrix}`
      }
    }
    assert.deepEqual(actual.map(digest), originals.map(step => step.sha256),
      `${suite} must preserve every original step, condition, command and order`)
  }
  const gate = doc.jobs.test
  assert.equal(gate['runs-on'], 'ubuntu-latest')
  assert.deepEqual(Object.keys(gate).sort(), ['needs', 'if', 'runs-on', 'timeout-minutes', 'strategy', 'steps'].sort())
  assert.equal(gate.steps.length, 3)
  assert.deepEqual(gate.steps.slice(0, 2).map(digest), baseline.steps.slice(0, 2).map(step => step.sha256))
  assert.deepEqual(gate.steps[2], {
    name: 'Require every parallel suite to succeed',
    env: { PLUGIN_TEST_RESULTS: '${{ toJSON(needs) }}' },
    run: 'node scripts/ops/plugin-tests-required-gate.mjs',
  })
}

test('all 129 original steps retain their commands, conditions and required-gate coverage', () => {
  assert.equal(baseline.sourceCommit, '2006826d772b9f693d878bff7d18bf275dead299')
  assert.equal(baseline.steps.length, 129)
  for (const step of baseline.steps) {
    assert.ok(step.jobs.length > 0)
    if (![0, 1, 60, 61, 62, 63, 64, 65, 66, 90, 91, 97].includes(step.index)) {
      assert.equal(step.jobs.length, 1, `${step.name} must execute exactly once`)
    }
  }
  assertParallelWorkflow(parseYamlDocument(workflow))
})

test('optional coverage requires both a successful Vitest run and a nonempty LCOV report', (t) => {
  const { steps } = parseYamlDocument(workflow).jobs.coverage
  const { run } = steps.find(step => step.name === 'Run tests with coverage')
  for (const [exitCode, report, expected] of [
    [1, 'nonempty', 1],
    [0, 'missing', 1],
    [0, 'empty', 1],
    [0, 'nonempty', 0],
  ]) {
    const cwd = mkdtempSync(join(tmpdir(), 'coverage-step-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    writeFileSync(join(cwd, 'pnpm'), `#!/bin/sh -e
printf '%s\\n' "$@" >> argv
mkdir -p packages/core-backend/coverage
case "$REPORT" in
  nonempty) echo TN: > packages/core-backend/coverage/lcov.info ;;
  empty) : > packages/core-backend/coverage/lcov.info ;;
esac
exit "$VITEST_EXIT"
`, { mode: 0o700 })
    const result = spawnSync('bash', ['-e', '-c', run], {
      cwd, env: { PATH: `${cwd}:/usr/bin:/bin`, REPORT: report, VITEST_EXIT: String(exitCode) },
    })
    assert.equal(readFileSync(join(cwd, 'argv'), 'utf8'), [
      '--filter', '@metasheet/core-backend', 'exec', 'vitest', 'run',
      '--coverage', '--coverage.reportOnFailure', '--maxWorkers=3', '--minWorkers=1',
    ].join('\n') + '\n')
    assert.equal(result.status, expected, `Vitest exit ${exitCode}, ${report} LCOV`)
  }
})

test('backend coverage goes to the job summary without PR write access', t => {
  const { steps } = parseYamlDocument(workflow).jobs.coverage
  const report = steps.at(-1)
  assert.equal(report.name, 'Summarize backend coverage')
  assert.deepEqual(Object.keys(report).sort(), ['name', 'run'])
  assert.equal(steps.at(-2).with.name, 'backend-lcov')
  const cwd = mkdtempSync(join(tmpdir(), 'coverage-summary-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const path = join(cwd, 'packages/core-backend/coverage')
  mkdirSync(path, { recursive: true })
  const output = join(cwd, 'summary.md')
  const summarize = input => {
    writeFileSync(join(path, 'lcov.info'), input)
    writeFileSync(output, 'Earlier step\n')
    return spawnSync('bash', ['-e', '-c', report.run], {
      cwd, env: { PATH: '/usr/bin:/bin', GITHUB_STEP_SUMMARY: output }, encoding: 'utf8',
    })
  }
  // Weight by instrumented lines, truncate like Istanbul, and never print paths.
  const first = 'SF:private-name.ts\nLF:1\nLH:1\nFNF:2\nFNH:1\nBRF:0\nBRH:0\nend_of_record\n'
  const second = 'SF:other.ts\nLF:2\nLH:1\nFNF:1\nFNH:0\nBRF:4\nBRH:3\nend_of_record\n'
  assert.equal(summarize(first + second).status, 0)
  const text = readFileSync(output, 'utf8')
  assert.ok(text.startsWith('Earlier step\n'))
  assert.ok(text.includes('| Lines | 2 / 3 | 66.66% |'))
  assert.ok(text.includes('| Functions | 1 / 3 | 33.33% |'))
  assert.ok(text.includes('| Branches | 3 / 4 | 75.00% |'))
  assert.ok(text.includes('backend-lcov'))
  assert.doesNotMatch(text, /private-name|other\.ts/)
  assert.equal(summarize(first).status, 0)
  assert.ok(readFileSync(output, 'utf8').includes('| Branches | 0 / 0 | n/a |'))
  for (const invalid of [
    '', first.replace('LH:1', 'LH:2'), first.replace('LH:1', 'LH:bad'),
    first + 'SF:truncated.ts\n', first.replace('SF:private-name.ts\n', ''),
    first.replace('SF:private-name.ts', 'SF:'), 'SF:extra.ts\n' + first,
    first.replace('LH:1', 'LH:2') + second,
    first.replace('LH:1', '') + second.replace('LH:1', 'LH:1\nLH:0'),
    first + second.replace('end_of_record', ''),
  ]) {
    assert.notEqual(summarize(invalid).status, 0)
    assert.equal(readFileSync(output, 'utf8'), 'Earlier step\n')
  }
})

test('Integration Guard floor rejects the old count, duplicate declarations and changes to the command', () => {
  const doc = parseYamlDocument(workflow)
  assert.doesNotThrow(() => assertParallelWorkflow(doc))
  for (const replacement of [
    'MIN_CONTRACT_TESTS=62',
    'MIN_CONTRACT_TESTS=67\nMIN_CONTRACT_TESTS=67',
    'MIN_CONTRACT_TESTS=67\nexit 0',
  ]) {
    const candidate = structuredClone(doc)
    const step = candidate.jobs.contracts.steps.find(step => step.id === 'integration-guard-contract')
    step.run = step.run.replace('MIN_CONTRACT_TESTS=67', replacement)
    assert.throws(() => assertParallelWorkflow(candidate))
  }
})

test('multitable mocked API additive step rejects missing, duplicate, changed, incomplete and misplaced wiring', () => {
  const doc = parseYamlDocument(workflow)
  assert.doesNotThrow(() => assertParallelWorkflow(doc))
  const stepIndex = candidate => candidate.jobs['multitable-db'].steps
    .findIndex(step => step.name === multitableMockedApiStep.name)
  const remove = candidate => {
    const steps = candidate.jobs['multitable-db'].steps
    return steps.splice(stepIndex(candidate), 1)[0]
  }
  const attachments = '  tests/integration/multitable-attachments.api.test.ts \\\n'
  const recordForm = '  tests/integration/multitable-record-form.api.test.ts \\\n'
  const mutations = [
    ['missing step', candidate => { remove(candidate) }],
    ['duplicate step', candidate => {
      const steps = candidate.jobs['multitable-db'].steps
      steps.splice(stepIndex(candidate) + 1, 0, structuredClone(steps[stepIndex(candidate)]))
    }],
    ['changed command', candidate => {
      const step = candidate.jobs['multitable-db'].steps[stepIndex(candidate)]
      step.run = step.run.replace('--reporter=default', '--reporter=dot')
    }],
    ['skipped command', candidate => { candidate.jobs['multitable-db'].steps[stepIndex(candidate)].run = 'echo skipped' }],
    ['disabled matrix condition', candidate => { candidate.jobs['multitable-db'].steps[stepIndex(candidate)].if = false }],
    ['omitted attachments file', candidate => {
      const step = candidate.jobs['multitable-db'].steps[stepIndex(candidate)]
      assert.ok(step.run.includes(attachments))
      step.run = step.run.replace(attachments, '')
    }],
    ['omitted record/form file', candidate => {
      const step = candidate.jobs['multitable-db'].steps[stepIndex(candidate)]
      assert.ok(step.run.includes(recordForm))
      step.run = step.run.replace(recordForm, '')
    }],
    ['wrong job', candidate => {
      const step = remove(candidate)
      candidate.jobs['runtime-db'].steps.unshift(step)
    }],
    ['wrong position', candidate => {
      const step = remove(candidate)
      const steps = candidate.jobs['multitable-db'].steps
      const postgresIndex = steps.findIndex(entry => entry.name === 'Start Postgres')
      steps.splice(postgresIndex + 1, 0, step)
    }],
  ]
  for (const [name, mutate] of mutations) {
    const candidate = structuredClone(doc)
    mutate(candidate)
    assert.throws(() => assertParallelWorkflow(candidate), undefined, name)
  }
})

test('platform role assign regression has exact whole-file ownership and exclusion', () => {
  const file = 'tests/integration/platform-role-assign-transaction.db.test.ts'
  const doc = parseYamlDocument(workflow)
  const occurrences = Object.entries(doc.jobs).flatMap(([job, config]) => (config.steps ?? []).flatMap(step =>
    (step.run ?? '').split('\n').filter(line => line.includes(file)).map(line => ({ job, step: step.id, line }))))
  assert.deepEqual(occurrences, [{ job: 'approval-db', step: 'approval-real-db-integration', line: '  '+file+' \\' }])
  requireExecutableRealDbStep(workflow, 'approval-real-db-integration')
  assert.equal(realDbStepWholeFileArgs(workflow, 'approval-real-db-integration').filter(argument => argument === file).length, 1)
  const config = readFileSync(new URL('../../packages/core-backend/vitest.config.ts', import.meta.url), 'utf8')
  assert.equal(config.split("'"+file+"'").length - 1, 1)
  assert.ok(isQuotedInTestExclude(config, file))
  assert.equal(isQuotedInTestExclude(config.replace("      '"+file+"',\n", ''), file), false)
  assert.equal(isQuotedInTestExclude(config.replace("      '"+file+"',", "      // '"+file+"',"), file), false)
  const line = '  '+file+' \\\n'
  for (const change of ['remove', 'duplicate', 'move']) {
    const candidate = structuredClone(doc)
    const step = candidate.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
    assert.ok(step.run.includes(line))
    step.run = step.run.replace(line, change === 'duplicate' ? line + line : '')
    if (change === 'move') candidate.jobs['runtime-db'].steps.find(entry => entry.run).run += line
    assert.throws(() => assertParallelWorkflow(candidate))
  }
})

test('platform role unassign regression has exact whole-file ownership and exclusion', () => {
  const file = 'tests/integration/platform-role-unassign-transaction.db.test.ts'
  const doc = parseYamlDocument(workflow)
  const occurrences = Object.entries(doc.jobs).flatMap(([job, config]) => (config.steps ?? []).flatMap(step =>
    (step.run ?? '').split('\n').filter(line => line.includes(file)).map(line => ({ job, step: step.id, line }))))
  assert.deepEqual(occurrences, [{ job: 'approval-db', step: 'approval-real-db-integration', line: '  '+file+' \\' }])
  requireExecutableRealDbStep(workflow, 'approval-real-db-integration')
  assert.equal(realDbStepWholeFileArgs(workflow, 'approval-real-db-integration').filter(argument => argument === file).length, 1)
  const config = readFileSync(new URL('../../packages/core-backend/vitest.config.ts', import.meta.url), 'utf8')
  assert.equal(config.split("'"+file+"'").length - 1, 1)
  assert.ok(isQuotedInTestExclude(config, file))
  assert.equal(isQuotedInTestExclude(config.replace("      '"+file+"',\n", ''), file), false)
  assert.equal(isQuotedInTestExclude(config.replace("      '"+file+"',", "      // '"+file+"',"), file), false)
  const line = '  '+file+' \\\n'
  for (const change of ['remove', 'duplicate', 'move']) {
    const candidate = structuredClone(doc)
    const step = candidate.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
    assert.ok(step.run.includes(line))
    step.run = step.run.replace(line, change === 'duplicate' ? line + line : '')
    if (change === 'move') candidate.jobs['runtime-db'].steps.find(entry => entry.run).run += line
    assert.throws(() => assertParallelWorkflow(candidate))
  }
})

for (const file of [
  'tests/integration/attendance-role-writers-transaction.db.test.ts',
  'tests/integration/delegated-scope-writers-transaction.db.test.ts',
  'tests/integration/platform-namespace-admission-transaction.db.test.ts',
  'tests/integration/platform-namespace-admission-bulk-transaction.db.test.ts',
  'tests/integration/legacy-permission-revoke-transaction.db.test.ts',
  'tests/integration/role-delegation-namespace-admission-transaction.db.test.ts',
  'tests/integration/admin-user-batch-birth-transaction.db.test.ts',
  'tests/integration/admin-user-single-birth-transaction.db.test.ts',
  'tests/integration/directory-member-comparison.db.test.ts',
  'tests/integration/dingtalk-openid-review.db.test.ts',
]) test(`${file} has exact whole-file ownership and exclusion`, () => {
  const doc = parseYamlDocument(workflow)
  const occurrences = Object.entries(doc.jobs).flatMap(([job, config]) => (config.steps ?? []).flatMap(step =>
    (step.run ?? '').split('\n').filter(line => line.includes(file)).map(line => ({ job, step: step.id, line }))))
  assert.deepEqual(occurrences, [{ job: 'approval-db', step: 'approval-real-db-integration', line: '  '+file+' \\' }])
  requireExecutableRealDbStep(workflow, 'approval-real-db-integration')
  assert.equal(realDbStepWholeFileArgs(workflow, 'approval-real-db-integration').filter(argument => argument === file).length, 1)
  const config = readFileSync(new URL('../../packages/core-backend/vitest.config.ts', import.meta.url), 'utf8')
  assert.equal(config.split("'"+file+"'").length - 1, 1)
  assert.ok(isQuotedInTestExclude(config, file))
  assert.equal(isQuotedInTestExclude(config.replace("      '"+file+"',\n", ''), file), false)
  assert.equal(isQuotedInTestExclude(config.replace("      '"+file+"',", "      // '"+file+"',"), file), false)
  const line = '  '+file+' \\\n'
  for (const change of ['remove', 'duplicate', 'move']) {
    const candidate = structuredClone(doc)
    const step = candidate.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
    assert.ok(step.run.includes(line))
    step.run = step.run.replace(line, change === 'duplicate' ? line + line : '')
    if (change === 'move') candidate.jobs['runtime-db'].steps.find(entry => entry.run).run += line
    assert.throws(() => assertParallelWorkflow(candidate))
  }
})

test('admin batch birth keeps its fail-not-skip sentinel and reviewed owner position', () => {
  const file = 'tests/integration/admin-user-batch-birth-transaction.db.test.ts'
  const doc = parseYamlDocument(workflow)
  const stepId = 'approval-real-db-integration'
  assert.equal(doc.jobs['approval-db'].steps.find(step => step.id === stepId).env.EXPECT_DB, '1')
  const source = readFileSync(new URL(`../../packages/core-backend/${file}`, import.meta.url), 'utf8')
  assert.match(source, /if \(process\.env\.EXPECT_DB === '1' && !databaseUrl\) throw new Error\('BATCH_BIRTH_DATABASE_REQUIRED'\)/)
  const line = '  '+file+' \\\n'
  const predecessor = '  tests/integration/role-delegation-namespace-admission-transaction.db.test.ts \\\n'
  for (const change of ['missing-expect-db', 'disabled-expect-db', 'wrong-position']) {
    const candidate = structuredClone(doc)
    const step = candidate.jobs['approval-db'].steps.find(entry => entry.id === stepId)
    if (change === 'missing-expect-db') delete step.env.EXPECT_DB
    if (change === 'disabled-expect-db') step.env.EXPECT_DB = '0'
    if (change === 'wrong-position') step.run = step.run.replace(line, '').replace(predecessor, line + predecessor)
    assert.throws(() => assertParallelWorkflow(candidate))
  }
})

test('direct permission regression has exact required-lane ownership and default exclusion', () => {
  const doc = parseYamlDocument(workflow)
  const file = 'tests/integration/direct-permission-writers.db.test.ts'
  const occurrences = Object.entries(doc.jobs).flatMap(([job, config]) => (config.steps ?? []).flatMap(step =>
    (step.run ?? '').split('\n').filter(line => line.includes(file)).map(line => ({ job, step: step.id, line }))))
  assert.deepEqual(occurrences, [{ job: 'approval-db', step: 'approval-real-db-integration', line: `  ${file} \\` }])
  requireExecutableRealDbStep(workflow, 'approval-real-db-integration')
  assert.equal(realDbStepWholeFileArgs(workflow, 'approval-real-db-integration').filter(argument => argument === file).length, 1)
  const config = readFileSync(new URL('../../packages/core-backend/vitest.config.ts', import.meta.url), 'utf8')
  assert.equal(config.split(`'${file}'`).length - 1, 1)
  assert.ok(isQuotedInTestExclude(config, file))
  assert.equal(isQuotedInTestExclude(config.replace(`      '${file}',\n`, ''), file), false)
  assert.equal(isQuotedInTestExclude(config.replace(`      '${file}',`, `      // '${file}',`), file), false)
})

test('attendance template runtime regression is a whole file exactly once in the required approval lane', () => {
  const doc = parseYamlDocument(workflow)
  const file = 'tests/integration/attendance-role-template-runtime.db.test.ts'
  const occurrences = Object.entries(doc.jobs).flatMap(([job, config]) => (config.steps ?? []).flatMap(step =>
    (step.run ?? '').split('\n').filter(line => line.includes(file)).map(line => ({ job, step: step.id, line }))))
  assert.deepEqual(occurrences, [{ job: 'approval-db', step: 'approval-real-db-integration', line: `  ${file} \\` }])
  const step = doc.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
  assert.ok(step.run.includes(`  tests/integration/directory-pull-source-gate.db.test.ts \\\n  ${file} \\\n`))
  requireExecutableRealDbStep(workflow, 'approval-real-db-integration')
  assert.equal(realDbStepWholeFileArgs(workflow, 'approval-real-db-integration').filter(argument => argument === file).length, 1)
  const config = readFileSync(new URL('../../packages/core-backend/vitest.config.ts', import.meta.url), 'utf8')
  assert.equal(config.split(`'${file}'`).length - 1, 1)
  assert.ok(isQuotedInTestExclude(config, file))
  assert.equal(isQuotedInTestExclude(config.replace(`      '${file}',\n`, ''), file), false)
  assert.equal(isQuotedInTestExclude(config.replace(`      '${file}',`, `      // '${file}',`), file), false)
  const source = readFileSync(new URL(`../../packages/core-backend/${file}`, import.meta.url), 'utf8')
  assert.match(source, /process\.env\.EXPECT_DB === '1'/)
  assert.match(source, /sentinel: EXPECT_DB lane must have DATABASE_URL/)
})

test('direct permission wiring rejects deletion, duplication and relocation', () => {
  const line = '  tests/integration/direct-permission-writers.db.test.ts \\\n'
  for (const change of ['remove', 'duplicate', 'move']) {
    const doc = structuredClone(parseYamlDocument(workflow))
    const step = doc.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
    assert.ok(step.run.includes(line))
    step.run = step.run.replace(line, change === 'duplicate' ? line + line : '')
    if (change === 'move') doc.jobs['runtime-db'].steps.find(entry => entry.run).run += line
    assert.throws(() => assertParallelWorkflow(doc))
  }
})

test('attendance template wiring rejects omissions, duplicates, wrong lanes and unknown additions', () => {
  const line = '  tests/integration/attendance-role-template-runtime.db.test.ts \\\n'
  const doc = parseYamlDocument(workflow)
  const step = doc.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
  assert.equal(step.run.split(line).length - 1, 1)
  assert.doesNotThrow(() => assertParallelWorkflow(doc))
  const mutations = [
    candidate => { const target = candidate.jobs['approval-db'].steps.find(entry => entry.id === step.id); target.run = target.run.replace(line, '') },
    candidate => { const target = candidate.jobs['approval-db'].steps.find(entry => entry.id === step.id); target.run = target.run.replace(line, line + line) },
    candidate => { const target = candidate.jobs['approval-db'].steps.find(entry => entry.id === step.id); target.run = target.run.replace(line, ''); candidate.jobs['runtime-db'].steps.find(entry => entry.run).run += line },
    candidate => { const target = candidate.jobs['approval-db'].steps.find(entry => entry.id === step.id); target.run = target.run.replace(line, '').replace('  tests/integration/authorization-input-census.db.test.ts \\\n', '  tests/integration/authorization-input-census.db.test.ts \\\n' + line) },
    candidate => { const target = candidate.jobs['approval-db'].steps.find(entry => entry.id === step.id); target.run = target.run.replace(line, line + '  tests/integration/unknown-new-suite.db.test.ts \\\n') },
  ]
  for (const mutate of mutations) {
    const candidate = structuredClone(doc)
    mutate(candidate)
    assert.throws(() => assertParallelWorkflow(candidate))
  }
})

for (const [file, predecessor] of [
  ['tests/integration/attendance-session-org-shadow.db.test.ts', 'tests/integration/attendance-punch-org-resolution.db.test.ts'],
  ['tests/integration/attendance-self-service-session-org.db.test.ts', 'tests/integration/attendance-punch-org-resolution.db.test.ts'],
  ['tests/integration/attendance-report-session-org.db.test.ts', 'tests/integration/attendance-punch-org-resolution.db.test.ts'],
  ['tests/integration/attendance-admin-config-session-org.db.test.ts', 'tests/integration/attendance-punch-org-resolution.db.test.ts'],
  ['tests/integration/attendance-cancel-round-decision-session-org.db.test.ts', 'tests/integration/attendance-punch-org-resolution.db.test.ts'],
  ['tests/integration/attendance-mirror-fence-session-org.db.test.ts', 'tests/integration/attendance-punch-org-resolution.db.test.ts'],
  ['tests/integration/attendance-timezone-display-browser.db.test.ts', 'tests/integration/attendance-multitimezone-browser.db.test.ts'],
]) {
  test(`${file} wiring rejects omissions, duplicates, relocation, wrong lanes and unknown additions`, () => {
    const exclusion = readFileSync(new URL('../../packages/core-backend/vitest.config.ts', import.meta.url), 'utf8')
    assert.ok(isQuotedInTestExclude(exclusion, file), file)
    const line = `  ${file} \\\n`
    const anchor = `  ${predecessor} \\\n`
    const doc = parseYamlDocument(workflow)
    // The timezone batch runs in the second attendance leg; everything else here is in the first.
    const attendanceStep = candidate => (file.includes('attendance-timezone-')
      ? candidate.jobs['attendance-plugin-db'].steps.find(entry => entry.id === 'attendance-plugin-timezone-real-db-integration')
      : candidate.jobs['attendance-db'].steps.find(entry => entry.id === 'attendance-real-db-integration'))
    const otherLane = candidate => candidate.jobs['runtime-db'].steps.find(entry => entry.run)
    assert.equal(attendanceStep(doc).run.split(line).length - 1, 1)
    assert.equal(attendanceStep(doc).run.split(anchor).length - 1, 1)
    assert.doesNotThrow(() => assertParallelWorkflow(doc))
    const mutations = [
      candidate => { attendanceStep(candidate).run = attendanceStep(candidate).run.replace(line, '') },
      candidate => { attendanceStep(candidate).run = attendanceStep(candidate).run.replace(line, line + line) },
      candidate => {
        // Move the entry ahead of its required predecessor.
        const step = attendanceStep(candidate)
        step.run = step.run.replace(line, '').replace(anchor, line + anchor)
        assert.equal(step.run.split(line).length - 1, 1)
      },
      candidate => { attendanceStep(candidate).run = attendanceStep(candidate).run.replace(line, ''); otherLane(candidate).run += line },
      candidate => { otherLane(candidate).run += line },
      candidate => { attendanceStep(candidate).run = attendanceStep(candidate).run.replace(line, line + '  tests/integration/unknown-new-suite.db.test.ts \\\n') },
    ]
    for (const mutate of mutations) {
      const candidate = structuredClone(doc)
      mutate(candidate)
      assert.throws(() => assertParallelWorkflow(candidate))
    }
  })
}

test('approval-db checks all three fresh reports and the two issuance cases', () => {
  const doc = parseYamlDocument(workflow)
  const steps = doc.jobs['approval-db'].steps
  const main = steps.findIndex(step => step.id === 'approval-real-db-integration')
  const files = realDbStepWholeFileArgs(workflow, 'approval-real-db-integration')
  for (const [i, name, count] of [[main - 1, 'disable', 1], [main, 'unassign', 1], [main, 'integration', files.length - 1]]) {
    const report = 'artifacts/approval-db/' + name + '.json'
    const commands = ['--reporter=json --outputFile.json=../../' + report, 'node scripts/ops/vitest-zero-skip.mjs ' + report + ' ' + count]
    if (name === 'integration') {
      const check = 'node scripts/ops/api-token-issuance-report.mjs ' + report
      commands.push(check)
      const candidate = structuredClone(doc)
      candidate.jobs['approval-db'].steps[i].run = steps[i].run.replace(check, check.replace('integration.json', 'unassign.json'))
      assert.throws(() => assertParallelWorkflow(candidate))
    }
    for (const command of commands) {
      assert.ok(steps[i].run.includes(command), command)
      const candidate = structuredClone(doc)
      candidate.jobs['approval-db'].steps[i].run = steps[i].run.replace(command, '')
      assert.throws(() => assertParallelWorkflow(candidate))
    }
  }
})

test('the issuance report requires both distinct route cases in the intended whole file', (t) => {
  const cli = fileURLToPath(new URL('./api-token-issuance-report.mjs', import.meta.url))
  const name = fileURLToPath(new URL('../../packages/core-backend/tests/integration/api-token-issuance-fence.db.test.ts', import.meta.url))
  const [gate, user] = ['batch gate', 'user key'].map(target => ({
    fullName: ' API token issuance fence (real PostgreSQL) U16 (route): a held ' + target + ' makes create and rotate retryable without changing tokens',
    status: 'passed',
  }))
  const rest = Array.from({ length: 28 }, (_, i) => ({ fullName: 'case ' + i, status: 'passed' }))
  const dir = mkdtempSync(join(tmpdir(), 'issuance-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const report = join(dir, 'integration.json')
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
  const runFiles = (...testResults) => {
    writeFileSync(report, JSON.stringify({ testResults }))
    return invoke(report)
  }
  const run = (assertionResults, file = name) => runFiles({ name: file, assertionResults })
  const valid = [...rest, gate, user]
  const target = { name, assertionResults: valid }
  const sibling = { name: name + '.other', assertionResults: [user] }
  const missing = invoke(report)
  writeFileSync(report, 'INVALID_REPORT_MUST_NOT_BE_ECHOED')
  const malformed = invoke(report)
  const success = run(valid)
  assert.equal(success.status, 0)
  assert.equal(success.stdout.trim(), 'API_TOKEN_ISSUANCE_REPORT: both route cases passed')
  assert.equal(run([...valid, { fullName: 'additional case', status: 'passed' }]).status, 0)
  assert.equal(runFiles(sibling, target).status, 0)
  for (const result of [
    missing, malformed, invoke(), invoke(report, report),
    run(valid, name + '.other'), run(rest), run([rest[0]]), run([gate, user]),
    run([...rest.slice(1), gate, user]),
    runFiles(target, target),
    runFiles({ name, assertionResults: [...rest, gate, rest[0]] }, sibling),
    run([...rest, gate, gate]), run([...rest, user, user]), run([...valid, gate]),
    run([...rest, gate, rest[0]]), run([...rest, user, rest[0]]), run([...valid, user]),
    run([...rest, user, { ...gate, status: 'skipped' }]),
  ]) {
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.trim(), 'API_TOKEN_ISSUANCE_REPORT: INCOMPLETE')
  }
})

test('the grant database suites are excluded from the default job and run whole-file in the required database job', () => {
  const doc = parseYamlDocument(workflow)
  const exclusion = readFileSync(new URL('../../packages/core-backend/vitest.config.ts', import.meta.url), 'utf8')
  requireExecutableRealDbStep(workflow, 'approval-real-db-integration')
  const args = realDbStepWholeFileArgs(workflow, 'approval-real-db-integration')
  for (const file of grantDbFiles) {
    assert.ok(isQuotedInTestExclude(exclusion, file), file)
    assert.equal(args.filter(arg => arg === file).length, 1, file)
    const step = doc.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
    const line = `  ${file} \\\n`
    const original = step.run
    for (const replacement of ['', line + line]) {
      step.run = original.replace(line, replacement)
      assert.throws(() => assertParallelWorkflow(doc))
    }
    step.run = original
  }
})

test('each database suite owns a fresh runner/database and migration ordering', () => {
  const doc = parseYamlDocument(workflow)
  for (const suite of ['checkpoint', 'runtime-db', 'multitable-db', 'approval-db', 'attendance-db', 'attendance-plugin-db']) {
    const steps = requiredSuiteJob(doc, suite).steps
    const setup = steps.findIndex(step => step.name === 'Start Postgres')
    const create = steps.findIndex(step => step.name === 'Create test database')
    assert.ok(setup > 0 && create > setup)
    if (suite === 'checkpoint') continue // its unchanged protocols create their own disposable DBs
    const migration = steps.findIndex(step => step.name === 'Run DB migrations')
    assert.ok(migration > create)
    assert.ok(steps.slice(migration + 1).some(step => step.run))
  }
})

test('removed/filtered/reordered steps, disabled suites and a weakened aggregate are rejected', () => {
  const browserGate = doc => doc.jobs['runtime-db'].steps.find(step => step.id === permissionBrowserStep.id)
  const mutations = [
    ...[permissionLifecycleStep, permissionBrowserStep].flatMap(gate => [
      doc => { const steps = doc.jobs['runtime-db'].steps; steps.splice(steps.findIndex(step => step.id === gate.id), 1) },
      doc => { doc.jobs['runtime-db'].steps.find(step => step.id === gate.id).if = false },
      doc => { doc.jobs['runtime-db'].steps.find(step => step.id === gate.id)['continue-on-error'] = true },
      doc => { const step = doc.jobs['runtime-db'].steps.find(step => step.id === gate.id); step.run = step.run.replace(/node scripts\/ops\/vitest-zero-skip[^\n]+\n/, '') },
    ]),
    doc => { delete doc.jobs['runtime-db'].services },
    doc => { doc.jobs['runtime-db'].services['permission-browser-postgres'].env.POSTGRES_INITDB_ARGS = '--locale=C.UTF-8' },
    doc => { browserGate(doc).env.DATABASE_URL = permissionLifecycleStep.env.DATABASE_URL },
    doc => { browserGate(doc).env.DELEGATED_SCOPE_EXACT_DEPARTMENT_ENABLED = 'true' },
    doc => { browserGate(doc).run = browserGate(doc).run.replace(`${permissionBrowserMigration}\n`, '') },
    doc => { browserGate(doc).run = browserGate(doc).run.replace(`${permissionBrowserCaseCount}\n`, '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-controlled-handover.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-single-member-intake.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['runtime-db'].steps.find(step => step.id === lockProtocolStepId); assert.ok(step.run.includes(lockProtocolZeroSkipLine)); step.run = step.run.replace(lockProtocolZeroSkipLine, '') },
    doc => { const step = doc.jobs['runtime-db'].steps.find(step => step.id === lockProtocolStepId); assert.ok(step.run.endsWith(lockProtocolZeroSkipLine)); step.run = `${step.run.slice(0, -1)} || true\n` },
    doc => { const step = doc.jobs['runtime-db'].steps.find(step => step.id === lockProtocolStepId); assert.ok(step.run.includes(lockProtocolJsonReporter)); step.run = step.run.replace(lockProtocolJsonReporter, '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/dingtalk-login-repair.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/dingtalk-login-repair.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['multitable-db'].steps.find(step => step.id === 'multitable-real-db-integration'); step.run = step.run.replace('  tests/integration/notification-delivery-result.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['multitable-db'].steps.find(step => step.id === 'multitable-real-db-integration'); const line = '  tests/integration/notification-delivery-result.db.test.ts \\\n', anchor = '  tests/integration/multitable-fwb-write-action-realdb.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-sync-membership-local-account-gate.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-sync-membership-local-account-gate.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/authz-version-protocol.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/authz-version-protocol.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-deprovision-effect-provider-schema.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-deprovision-effect-provider-schema.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-deprovision-provider-evidence.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-deprovision-provider-evidence.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-departure-vouching.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-departure-vouching.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-unbind-intent-persistence.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-adapter-golden-parity.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-adapter-golden-parity.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-unbind-intent-persistence.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/security-action-privilege.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/security-action-privilege.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/security-action-proof.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/security-action-proof.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-integration-capabilities.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-integration-capabilities.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, line + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-integration-capability-resolve.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-integration-capability-resolve.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(line) && step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-integration-capability-resolve.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, line + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-integration-capabilities-patch.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-integration-capabilities-patch.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, ''); const other = doc.jobs['multitable-db'].steps.find(step => step.id === 'multitable-real-db-integration'); const anchor = '  tests/integration/notification-delivery-result.db.test.ts \\\n'; assert.ok(other.run.includes(anchor)); other.run = other.run.replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-integration-capabilities-patch.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, line + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/attendance-notification-defer.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/attendance-notification-defer.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/feishu-mock-harness-smoke.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/feishu-mock-harness-smoke.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/directory-integration-lifecycle-history-readable.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-integration-lifecycle-history-readable.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, line + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/notification-verification-test-send.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/notification-verification-test-send.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/notification-verification-production.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/notification-verification-production.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/notification-capability-production.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/notification-capability-production.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/approval-personal-notices.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/approval-personal-notices.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/notification-endpoints-preferences.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/notification-endpoints-preferences.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/notification-endpoints-preferences.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, line + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/session-token-invite-lifecycle.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/session-token-invite-lifecycle.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/session-token-invite-lifecycle.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, line + line) },
    ...['db', 'api'].flatMap(kind => [
      doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = `  tests/integration/approval-routing-policy-required.${kind}.test.ts \\\n`; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, '') },
      doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = `  tests/integration/approval-routing-policy-required.${kind}.test.ts \\\n`, anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(line) && step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
      doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = `  tests/integration/approval-routing-policy-required.${kind}.test.ts \\\n`; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, line + line) },
    ]),
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const db = '  tests/integration/approval-routing-policy-required.db.test.ts \\\n', api = '  tests/integration/approval-routing-policy-required.api.test.ts \\\n'; assert.ok(step.run.includes(db + api)); step.run = step.run.replace(db + api, api + db) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/authorization-input-serialization.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/authorization-input-serialization.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(line) && step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); step.run = step.run.replace('  tests/integration/authorization-input-census.db.test.ts \\\n', '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/authorization-input-census.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(line) && step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-pull-source-gate.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, '') },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-pull-source-gate.db.test.ts \\\n', anchor = '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n'; assert.ok(step.run.includes(line) && step.run.includes(anchor)); step.run = step.run.replace(line, '').replace(anchor, anchor + line) },
    doc => { const step = doc.jobs['approval-db'].steps.find(step => step.id === 'approval-real-db-integration'); const line = '  tests/integration/directory-pull-source-gate.db.test.ts \\\n'; assert.ok(step.run.includes(line)); step.run = step.run.replace(line, line + line) },
    doc => { doc.jobs.unit.steps.find(step => step.name === phase5CacheStep.name).if = false },
    doc => { doc.jobs.unit.steps.find(step => step.name === phase5CacheStep.name).run = 'node --test scripts/ops/phase5-cache-hit-rate-contract.test.mjs\n' },
    doc => { doc.jobs.unit.steps.push(structuredClone(phase5CacheStep)) },
    doc => { const steps = doc.jobs.unit.steps; steps.splice(steps.findIndex(step => step.name === directoryClientLintStep.name), 1) },
    doc => { doc.jobs.unit.steps.find(step => step.name === directoryClientLintStep.name).run += ' || true' },
    doc => { doc.jobs.unit.steps.find(step => step.name === directoryClientLintStep.name).if = false },
    doc => { doc.jobs.unit.steps.find(step => step.name === directoryClientLintStep.name)['working-directory'] = '.' },
    doc => { const steps = doc.jobs.unit.steps; const index = steps.findIndex(step => step.name === directoryClientLintStep.name); [steps[index - 1], steps[index]] = [steps[index], steps[index - 1]] },
    doc => { doc.jobs.unit.steps.push(structuredClone(directoryClientLintStep)) },
    doc => { const step = doc.jobs.unit.steps.find(s => s.name === directoryClientLintStep.name); assert.ok(step.run.includes(' src/directory/adapters/dingtalk-directory-adapter.ts')); step.run = step.run.replace(' src/directory/adapters/dingtalk-directory-adapter.ts', '') },
    doc => { const step = doc.jobs.unit.steps.find(s => s.name === directoryClientLintStep.name); assert.ok(step.run.includes(' src/integrations/wecom/client.ts')); step.run = step.run.replace(' src/integrations/wecom/client.ts', '') },
    doc => { const step = doc.jobs.unit.steps.find(s => s.name === directoryClientLintStep.name); assert.ok(step.run.includes(' src/directory/adapters/wecom-directory-adapter.ts')); step.run = step.run.replace(' src/directory/adapters/wecom-directory-adapter.ts', '') },
    doc => { const step = doc.jobs.unit.steps.find(s => s.name === directoryClientLintStep.name); assert.ok(step.run.includes(' src/directory/adapters/wecom-directory-errors.ts')); step.run = step.run.replace(' src/directory/adapters/wecom-directory-errors.ts', '') },
    doc => { const step = doc.jobs.unit.steps.find(s => s.name === directoryClientLintStep.name); assert.ok(step.run.includes(' src/auth/external/wecom-identity-adapter.ts')); step.run = step.run.replace(' src/auth/external/wecom-identity-adapter.ts', '') },
    doc => { doc.jobs.unit.steps.pop() },
    doc => { doc.jobs['core-backend'].steps.find(step => step.name === 'Run core-backend tests').run += ' -t selected' },
    doc => {
      const step = doc.jobs.unit.steps.find(step => step.name === 'Run elearning V0.1 unit canaries')
      step.run = step.run.replace('  tests/unit/elearning-gradebook-routes.test.ts \\\n', '')
    },
    doc => {
      const step = doc.jobs.unit.steps.find(s => s.name === 'Run elearning V0.1 unit canaries')
      step.run = step.run.replace('  tests/unit/elearning-onboarding-inbox.test.ts \\\n', '')
    },
    doc => { doc.jobs['attendance-db'].steps.find(step => step.id === 'attendance-real-db-integration').if = false },
    doc => { doc.jobs['multitable-db'].steps.find(step => step.id === 'multitable-real-db-integration').run = 'echo skipped' },
    doc => { doc.jobs.contracts.steps.reverse() },
    ...[
      [closeoutContractsStep, '  scripts/ops/dingtalk-closeout-env-contract.test.mjs \\\n'],
      [canaryExclusionConsistencyStep, 'scripts/ops/dingtalk-lifecycle-canary-exclusion-consistency.test.mjs'],
      [directoryWiringContractsStep, '  scripts/ops/directory-deprovision-writer-ci-wiring.test.mjs \\\n'],
      [directoryWiringContractsStep, ' \\\n  scripts/ops/directory-deprovision-provider-scope-ci-wiring.test.mjs'],
      [approvalRoutingWiringContractStep, 'scripts/ops/approval-routing-prerequisite-ci-wiring.test.mjs'],
    ].flatMap(([promoted, file]) => [
      doc => { const steps = doc.jobs.contracts.steps; steps.splice(steps.findIndex(step => step.name === promoted.name), 1) },
      doc => { doc.jobs.contracts.steps.find(step => step.name === promoted.name).run += ' || true' },
      doc => { doc.jobs.contracts.steps.find(step => step.name === promoted.name).if = false },
      doc => { doc.jobs.contracts.steps.find(step => step.name === promoted.name)['continue-on-error'] = true },
      doc => { const step = doc.jobs.contracts.steps.find(step => step.name === promoted.name); assert.ok(step.run.includes(file)); step.run = step.run.replace(file, '') },
      doc => { const steps = doc.jobs.contracts.steps; const index = steps.findIndex(step => step.name === promoted.name); [steps[index - 1], steps[index]] = [steps[index], steps[index - 1]] },
      doc => { doc.jobs.contracts.steps.push(structuredClone(promoted)) },
    ]),
    doc => { doc.jobs.permissions.steps.at(-1).run = 'true' },
    doc => { doc.jobs.unit.if = false },
    doc => { doc.jobs.unit['continue-on-error'] = true },
    doc => { doc.jobs.unit.needs = ['contracts'] },
    doc => { doc.jobs.unit.strategy.matrix['node-version'] = ['18.x'] },
    doc => { doc.jobs.unit.env = { DATABASE_URL: '' } },
    doc => { doc.jobs.test.needs.pop() },
    doc => { doc.jobs.test.if = 'success()' },
    doc => { doc.jobs.test.name = 'new name' },
    doc => { doc.jobs.test.steps.at(-1).run += ' || true' },
    doc => { doc.jobs.test.steps.at(-1).if = false },
    doc => { doc.jobs.coverage.steps.pop() },
    doc => { delete doc.on; delete doc.True },
    doc => { doc.concurrency.group = 'shared-across-PRs' },
  ]
  for (const mutate of mutations) {
    const candidate = structuredClone(parseYamlDocument(workflow))
    mutate(candidate)
    assert.throws(() => assertParallelWorkflow(candidate))
  }
})

test('the core-backend shards are complete: a dropped, extra, repeated or mismatched shard is refused', () => {
  const doc = parseYamlDocument(workflow)
  const coreStep = candidate => candidate.jobs[SHARDED_SUITE].steps.find(step => step.name === 'Run core-backend tests')
  const shards = shardsOfCommand(coreStep(doc).run)
  assert.ok(shards.length >= 2)
  assert.deepEqual(requiredSuiteJob(doc, SHARDED_SUITE).strategy.matrix.shard, shards)
  const setShards = value => candidate => { candidate.jobs[SHARDED_SUITE].strategy.matrix.shard = value }
  const setCommand = replace => candidate => {
    const step = coreStep(candidate)
    const before = step.run
    step.run = replace(before)
    assert.notEqual(step.run, before)
  }
  const total = `/${shards.length}`
  const mutations = {
    'last shard dropped': setShards(shards.slice(0, -1)),
    'first shard dropped': setShards(shards.slice(1)),
    'shard beyond the total': setShards([...shards, shards.length + 1]),
    'shard run twice instead of its sibling': setShards(shards.map(() => 1)),
    'no shard matrix': candidate => { delete candidate.jobs[SHARDED_SUITE].strategy.matrix.shard },
    'matrix exclude': candidate => { candidate.jobs[SHARDED_SUITE].strategy.matrix.exclude = [{ shard: 2 }] },
    'fail-fast cancels the sibling': candidate => { candidate.jobs[SHARDED_SUITE].strategy['fail-fast'] = true },
    'larger total in the command': setCommand(run => run.replace(total, `/${shards.length + 1}`)),
    'total of one': setCommand(run => run.replace(total, '/1')),
    'same literal shard on every leg': setCommand(run => run.replace('\${{ matrix.shard }}', '1')),
    'no shard flag': setCommand(run => run.replace(/ --shard=\S+ matrix\.shard \}\}\/\d/, '')),
    'path filter': setCommand(run => run.replace(' --shard', ' tests/unit --shard')),
    'swallowed failure': setCommand(run => run.replace('\n', ' || true\n')),
    'conditional step': candidate => { coreStep(candidate).if = 'matrix.shard == 1' },
    'step continue-on-error': candidate => { coreStep(candidate)['continue-on-error'] = true },
    'conditional job': candidate => { candidate.jobs[SHARDED_SUITE].if = false },
    'job continue-on-error': candidate => { candidate.jobs[SHARDED_SUITE]['continue-on-error'] = true },
    'job removed': candidate => { delete candidate.jobs[SHARDED_SUITE] },
    'shard that does not report': candidate => {
      candidate.jobs[SHARDED_SUITE].steps = candidate.jobs[SHARDED_SUITE].steps.filter(step => step.id !== shardPassedStep.id)
    },
    'shard that reports before its tests': candidate => {
      const { steps } = candidate.jobs[SHARDED_SUITE]
      const at = steps.findIndex(step => step.id === shardPassedStep.id)
      steps.splice(at - 1, 2, steps[at], steps[at - 1])
    },
    'shard that reports after a failure': candidate => {
      candidate.jobs[SHARDED_SUITE].steps.find(step => step.id === shardPassedStep.id).if = 'always()'
    },
    'output of a shard dropped': candidate => { delete candidate.jobs[SHARDED_SUITE].outputs.shard_2 },
    'output that is always set': candidate => { candidate.jobs[SHARDED_SUITE].outputs.shard_2 = 'passed' },
    'shared artifact name': candidate => { candidate.jobs[SHARDED_SUITE].steps.at(-1).with.name = `test-results-${SHARDED_SUITE}-${nodeMatrix}` },
    'shard flag in a job without shards': candidate => {
      const step = candidate.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
      step.run = step.run.replace('--reporter=dot', '--reporter=dot --shard=1/2')
    },
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const candidate = structuredClone(doc)
    mutate(candidate)
    assert.throws(() => assertParallelWorkflow(candidate), { name: 'AssertionError' }, name)
  }
  for (const [from, to] of [
    [`        shard: [${shards.join(', ')}]\n`, '        shard: [1]\n'],
    [`}}${total}\n`, `}}/${shards.length + 1}\n`],
  ]) {
    assert.equal(workflow.split(from).length, 2)
    // The text-only guards (no YAML parser) refuse it too, whichever suite they read.
    assert.throws(() => requiredSuiteJobBody(workflow.replace(from, to), 'contracts'), { name: 'AssertionError' })
  }
})

test('the required gate depends on every leg, and every leg result reaches it', () => {
  const doc = parseYamlDocument(workflow)
  const optional = ['test', ...Object.keys(baseline.otherJobs)]
  assert.deepEqual(doc.jobs.test.needs, Object.keys(doc.jobs).filter(id => !optional.includes(id)))
  for (const suite of REQUIRED_SUITES) {
    const candidate = structuredClone(doc)
    candidate.jobs.test.needs = candidate.jobs.test.needs.filter(id => id !== suite)
    assert.throws(() => assertParallelWorkflow(candidate), { name: 'AssertionError' }, suite)
  }
})

test('the two attendance legs are one complete partition of the original command', () => {
  const doc = parseYamlDocument(workflow)
  const legs = [['attendance-db', 'attendance-real-db-integration'], ['attendance-plugin-db', 'attendance-plugin-timezone-real-db-integration']]
  const step = (candidate, leg) => candidate.jobs[legs[leg][0]].steps.find(entry => entry.id === legs[leg][1])
  const files = leg => [...step(doc, leg).run.matchAll(/^\s+(tests\/integration\/\S+) \\$/gm)].map(match => match[1])
  assert.equal(files(0).filter(file => files(1).includes(file)).length, 0, 'No file runs in both legs')
  const timezone = '  tests/integration/attendance-daily-calendar.db.test.ts \\\n'
  const shared = '  tests/integration/attendance-expiry-service.test.ts \\\n'
  const drop = (leg, line) => candidate => {
    const target = step(candidate, leg)
    assert.equal(target.run.split(line).length, 2)
    target.run = target.run.replace(line, '')
  }
  const add = (leg, anchor, line) => candidate => {
    const target = step(candidate, leg)
    assert.equal(target.run.split(anchor).length, 2)
    target.run = target.run.replace(anchor, anchor + line)
  }
  const mutations = {
    'plugin suite dropped': drop(1, attendancePluginLine),
    'plugin suite in both legs': add(0, attendancePluginPredecessor, attendancePluginLine),
    'plugin suite moved back without its setup': candidate => {
      drop(1, attendancePluginLine)(candidate)
      add(0, attendancePluginPredecessor, attendancePluginLine)(candidate)
    },
    'timezone suite dropped': drop(1, timezone),
    'shared suite dropped': drop(0, shared),
    'shared suite in both legs': add(1, attendancePluginLine, shared),
    'suite moved to the other leg': candidate => { drop(0, shared)(candidate); add(1, attendancePluginLine, shared)(candidate) },
    'timezone batch on the shared database': candidate => {
      step(candidate, 1).run = step(candidate, 1).run.replaceAll('attendance_timezone_ci', 'metasheet_test')
    },
    'conditional step': candidate => { step(candidate, 1).if = false },
    'other database': candidate => { step(candidate, 1).env.DATABASE_URL += '_other' },
    'no migration': candidate => {
      const steps = candidate.jobs['attendance-plugin-db'].steps
      steps.splice(steps.findIndex(entry => entry.name === 'Run DB migrations'), 1)
    },
    'no web build': candidate => {
      const steps = candidate.jobs['attendance-plugin-db'].steps
      steps.splice(steps.findIndex(entry => entry.name === 'Build web app'), 1)
    },
    'job removed': candidate => { delete candidate.jobs['attendance-plugin-db'] },
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const candidate = structuredClone(doc)
    mutate(candidate)
    assert.throws(() => assertParallelWorkflow(candidate), { name: 'AssertionError' }, name)
  }
})

test('the preparation and cleanup of the plugin and timezone suites cannot move to the other attendance job', () => {
  const doc = parseYamlDocument(workflow)
  const names = ['Build web app', 'Prepare real attendance browser qualification',
    'Create isolated attendance timezone database', 'Remove isolated attendance timezone database']
  for (const name of names) {
    const candidate = structuredClone(doc)
    const from = candidate.jobs['attendance-plugin-db'].steps
    const [step] = from.splice(from.findIndex(entry => entry.name === name), 1)
    assert.equal(step.name, name)
    const to = candidate.jobs['attendance-db'].steps
    const tests = to.findIndex(entry => entry.id === 'attendance-real-db-integration')
    to.splice(name.startsWith('Remove') ? tests + 1 : tests, 0, step)
    assert.throws(() => assertParallelWorkflow(candidate), { name: 'AssertionError' }, name)
  }
})

test('the capability PATCH DB suite is accepted at any position of the approval real-DB step', () => {
  const line = '  tests/integration/directory-integration-capabilities-patch.db.test.ts \\\n'
  for (const anchor of [
    '  tests/integration/directory-source-freeze-lock-correctness.db.test.ts \\\n',
    '  tests/integration/approval-comments.db.test.ts \\\n',
  ]) {
    const candidate = structuredClone(parseYamlDocument(workflow))
    const step = candidate.jobs['approval-db'].steps.find(entry => entry.id === 'approval-real-db-integration')
    assert.ok(step.run.includes(line) && step.run.includes(anchor))
    step.run = step.run.replace(line, '').replace(anchor, anchor + line)
    assert.equal(step.run.split(line).length - 1, 1)
    assert.doesNotThrow(() => assertParallelWorkflow(candidate))
  }
})

const success = () => Object.fromEntries(REQUIRED_SUITES.map(id => [id, {
  result: 'success', outputs: id === SHARDED_SUITE ? shardOutputs() : {},
}]))

test('Node-only wiring guards require exact gate headers without Python or npm dependencies', () => {
  for (const suite of REQUIRED_SUITES) assert.ok(requiredSuiteJobBody(workflow, suite))
  for (const candidate of [
    workflow.replace(`    needs: [${REQUIRED_SUITES.join(', ')}]`, '    needs: [contracts]'),
    workflow.replace('\n    if: always()\n', '\n    if: success()\n'),
    workflow.replace('  contracts:\n', '  "contracts":\n'),
    workflow.replace('  contracts:\n', '  contracts:\n    if: false\n'),
    workflow.replace('  contracts:\n', '  contracts:\n    continue-on-error: true\n'),
    workflow.replace('        node-version: [20.x]', '        node-version: [18.x]'),
    workflow.replace('    needs: [contracts, permissions]', '    needs: [permissions]'),
    workflow.replace("          - '127.0.0.1:5433:5432'", "          - '0.0.0.0:5433:5432'"),
  ]) {
    assert.notEqual(candidate, workflow)
    assert.throws(() => requiredSuiteJobBody(candidate, 'contracts'))
  }
  const code = `import { readFileSync } from 'node:fs';
    import { requiredSuiteJobBody } from ${JSON.stringify(new URL('./plugin-tests-workflow-contract.mjs', import.meta.url).href)};
    const source = readFileSync(${JSON.stringify(fileURLToPath(new URL('../../.github/workflows/plugin-tests.yml', import.meta.url)))}, 'utf8');
    requiredSuiteJobBody(source, 'contracts');`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', env: { ...process.env, PATH: '', Path: '' },
  })
  assert.equal(result.status, 0, result.stderr)
})

test('every failure, cancellation, skip, missing or unknown suite fails the required gate', () => {
  requireSuccessfulSuites(success())
  for (const suite of REQUIRED_SUITES) {
    for (const status of ['failure', 'cancelled', 'skipped', 'pending', 'SUCCESS', '', null, undefined]) {
      const results = success()
      results[suite].result = status
      assert.throws(() => requireSuccessfulSuites(results))
    }
    const missing = success()
    delete missing[suite]
    assert.throws(() => requireSuccessfulSuites(missing))
  }
  // A shard cancelled before it started leaves the matrix `success` and its own output empty.
  for (const shard of Object.keys(shardOutputs())) {
    for (const value of [undefined, '', 'failed']) {
      const results = success()
      if (value === undefined) delete results[SHARDED_SUITE].outputs[shard]
      else results[SHARDED_SUITE].outputs[shard] = value
      assert.throws(() => requireSuccessfulSuites(results))
    }
  }
  assert.equal(Object.keys(shardOutputs()).length, REQUIRED_SHARDS)
  const silent = success()
  delete silent[SHARDED_SUITE].outputs
  assert.throws(() => requireSuccessfulSuites(silent))
  assert.throws(() => requireSuccessfulSuites({ ...success(), unexpected: { result: 'success' } }))
  for (const input of [null, [], {}, 'success']) assert.throws(() => requireSuccessfulSuites(input))
})

test('required-gate executable propagates failure and never prints its input environment', () => {
  const cli = fileURLToPath(new URL('./plugin-tests-required-gate.mjs', import.meta.url))
  const cases = [[JSON.stringify(success()), 0], ['not-json-private-value', 1], ['null', 1], [undefined, 1]]
  for (const suite of REQUIRED_SUITES) {
    for (const status of ['failure', 'cancelled', 'skipped']) {
      const results = success()
      results[suite].result = status
      cases.push([JSON.stringify(results), 1])
    }
  }
  for (const [input, expected] of cases) {
    const env = { ...process.env }
    delete env.PLUGIN_TEST_RESULTS
    if (input !== undefined) env.PLUGIN_TEST_RESULTS = input
    const result = spawnSync(process.execPath, [cli], { encoding: 'utf8', env })
    assert.equal(result.status, expected)
    assert.doesNotMatch(result.stdout + result.stderr, /not-json|private-value|"result"/)
  }
})
