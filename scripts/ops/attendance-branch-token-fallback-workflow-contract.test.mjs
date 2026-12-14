import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'

const repoRoot = process.cwd()

const workflows = [
  '.github/workflows/attendance-branch-protection-prod.yml',
  '.github/workflows/attendance-branch-policy-drift-prod.yml',
]

const currentRequiredChecks = [
  'contracts (strict)',
  'contracts (dashboard)',
  'pr-validate',
  'test (20.x)',
  'contracts (openapi)',
  'web-tests',
  'stock-prep PowerShell 5.1 acceptance',
  'attendance-web-guard',
  'integration-guard',
  'ssh host-key pin contract (fail-closed known_hosts)',
  'observation-kit contract (read-only SQL census + runbook gating)',
  'recovery-schema-drift',
  'Approval browser verify (chromium)',
  'docker publish and deploy window contracts',
]

for (const workflow of workflows) {
  test(`${workflow} retries with github.token when configured token is stale`, () => {
    const raw = readFileSync(path.join(repoRoot, workflow), 'utf8')

    assert.match(raw, /GH_TOKEN:\s+\$\{\{\s*secrets\.ATTENDANCE_ADMIN_GH_TOKEN\s+\|\|\s+github\.token\s*\}\}/)
    assert.match(raw, /GH_TOKEN_FALLBACK:\s+\$\{\{\s*github\.token\s*\}\}/)
    assert.match(raw, /run_check_once\(\)\s+\{/)
    assert.match(raw, /grep -Eqi "Bad credentials\|HTTP 401" "\$log_file"/)
    assert.match(raw, /retrying with github\.token fallback/)
    assert.match(raw, /run_check_once "\$\{GH_TOKEN_FALLBACK\}" "github-token-fallback"/)
  })
}

test('branch protection checker sends a single graphql query field', () => {
  const raw = readFileSync(path.join(repoRoot, 'scripts/ops/attendance-check-branch-protection.sh'), 'utf8')
  const queryFieldCount = [...raw.matchAll(/-f query=/g)].length

  assert.equal(queryFieldCount, 1)
  assert.match(raw, /requiredStatusCheckContexts/)
})

test('both production workflows use the reviewed main policy by default and retain explicit overrides', () => {
  const checks = readFileSync('scripts/ops/attendance-main-required-checks.txt', 'utf8').trim().split(/\r?\n/)
  assert.deepEqual(checks, currentRequiredChecks)
  for (const workflow of workflows) {
    const raw = readFileSync(workflow, 'utf8')
    assert.match(raw, /required_checks_csv:\s*\n(?: +.*\n){2} +default: ''/)
    assert.match(raw, /require_strict:\s*\n(?: +.*\n){2} +default: 'false'/)
    assert.ok(raw.includes('REQUIRED_CHECKS_CSV: ${{ inputs.required_checks_csv }}'))
    assert.ok(raw.includes("REQUIRE_STRICT: ${{ inputs.require_strict || 'false' }}"))
    assert.ok(raw.includes("REQUIRE_ENFORCE_ADMINS: ${{ inputs.require_enforce_admins || 'true' }}"))
    assert.ok(raw.includes("REQUIRE_PR_REVIEWS: ${{ inputs.require_pr_reviews || 'false' }}"))
    assert.ok(raw.includes('./scripts/ops/attendance-check-branch-protection.sh'))
  }
})

test('nightly dispatch inherits the protected check list and the configured synthetic organization', () => {
  const raw = readFileSync('scripts/ops/attendance-post-merge-verify.sh', 'utf8')
  for (const variable of ['REQUIRED_CHECKS_CSV', 'LOCALE_ZH_ORG_ID']) {
    assert.ok(raw.includes(variable + '="${' + variable + ':-}"'))
  }
  assert.ok(raw.includes('REQUIRE_STRICT="${REQUIRE_STRICT:-false}"'))
  assert.ok(raw.includes('REQUIRE_ENFORCE_ADMINS="${REQUIRE_ENFORCE_ADMINS:-true}"'))
  assert.ok(raw.includes('REQUIRE_PR_REVIEWS="${REQUIRE_PR_REVIEWS:-false}"'))
  assert.ok(raw.includes('EXPECT_PRODUCT_MODE="${EXPECT_PRODUCT_MODE:-platform}"'))
  assert.ok(raw.includes('-f "required_checks_csv=${REQUIRED_CHECKS_CSV}"'))
  assert.ok(raw.includes('-f "require_strict=${REQUIRE_STRICT}"'))
  assert.ok(raw.includes('-f "org_id=${LOCALE_ZH_ORG_ID}"'))
  const nightly = readFileSync('.github/workflows/attendance-post-merge-verify-nightly.yml', 'utf8')
  assert.ok(nightly.includes('API_BASE: ${{ vars.ATTENDANCE_API_BASE }}'))
  assert.ok(nightly.includes('LOCALE_ZH_WEB_URL: ${{ vars.ATTENDANCE_WEB_BASE_URL }}'))
  assert.match(raw, /"attendance-locale-zh-smoke-prod\.yml"[^\n]*\n[^\n]*\n\s*-f "drill_fail=false"/)
  const smoke = readFileSync('.github/workflows/attendance-locale-zh-smoke-prod.yml', 'utf8')
  assert.ok(smoke.includes('inputs.org_id || vars.ATTENDANCE_SYNTHETIC_ORG_ID'))
})

test('the actual branch checker rejects policy drift and unreadable settings on REST and GraphQL', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'attendance-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'gh'), `#!/bin/sh
if [ "$2" = graphql ]; then
  printf '%s\\n' "$GRAPHQL_RESPONSE"
elif [ "$GRAPHQL_RESPONSE" ]; then
  echo 'HTTP 403' >&2
  exit 1
else
  printf '%s\\n' "$REST_RESPONSE"
fi
`, { mode: 0o755 })

  for (const transport of ['rest', 'graphql']) {
    function check({ strict = false, expected = 'false', contexts = currentRequiredChecks, admins = true, required = '' } = {}) {
      const rest = { required_status_checks: { strict, contexts }, enforce_admins: { enabled: admins } }
      const rule = { pattern: 'main', requiresStrictStatusChecks: strict, isAdminEnforced: admins, requiredStatusCheckContexts: contexts }
      const graphql = { data: { repository: { branchProtectionRules: { nodes: [rule] } } } }
      const result = spawnSync('bash', ['scripts/ops/attendance-check-branch-protection.sh'], {
        cwd: repoRoot, encoding: 'utf8',
        env: {
          PATH: dir + path.delimiter + process.env.PATH,
          REST_RESPONSE: JSON.stringify(rest),
          GRAPHQL_RESPONSE: transport === 'graphql' ? JSON.stringify(graphql) : '',
          REQUIRE_STRICT: expected, REQUIRE_PR_REVIEWS: 'false', REQUIRE_ENFORCE_ADMINS: 'true',
          REQUIRED_CHECKS_CSV: required,
        },
      })
      assert.ifError(result.error)
      return result
    }

    for (const options of [{}, { strict: true, expected: 'true' }, { required: 'custom', contexts: ['custom'] }]) {
      const result = check(options)
      assert.equal(result.status, 0, result.stderr)
    }
    for (const [options, reason] of [
      [{ strict: true }, 'STRICT_UNEXPECTED'],
      [{ expected: 'true' }, 'STRICT_NOT_ENABLED'],
      [{ expected: 'invalid' }, 'INVALID_REQUIRE_STRICT'],
      [{ strict: null }, 'STRICT_UNREADABLE'],
      [{ strict: 'false' }, 'STRICT_UNREADABLE'],
      [{ admins: false }, 'ENFORCE_ADMINS_DISABLED'],
      [{ contexts: [] }, 'REQUIRED_CHECKS_MISSING'],
      [{ contexts: currentRequiredChecks.slice(0, -1) }, 'REQUIRED_CHECKS_MISSING'],
    ]) {
      const result = check(options)
      assert.equal(result.status, 1, result.stderr)
      assert.ok(result.stderr.includes('reason=' + reason), result.stderr)
    }
  }
})
