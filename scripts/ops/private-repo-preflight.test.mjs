import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { inspectPrivateSwitch } from './private-repo-preflight.mjs'

const yaml = createRequire(import.meta.url)('js-yaml')
const root = new URL('../../', import.meta.url)
const files = ['LICENSE', '.github/workflows/prod-health-probe-monitor.yml']
const mainSha = 'a'.repeat(40)
const required = readFileSync(new URL('./attendance-main-required-checks.txt', import.meta.url), 'utf8').trim().split(/\r?\n/)

function fixture(visibility = 'public') {
  const data = {
    '/repos/zensgit/metasheet2': { full_name: 'zensgit/metasheet2', default_branch: 'main', visibility },
    '/repos/zensgit/metasheet2/branches/main': {
      name: 'main', protected: true, commit: { sha: mainSha },
      protection: { required_status_checks: { contexts: [...required] } },
    },
  }
  for (const path of files) {
    data['/repos/zensgit/metasheet2/contents/' + path + '?ref=' + mainSha] = {
      type: 'file', encoding: 'base64', content: readFileSync(new URL(path, root)).toString('base64'),
    }
  }
  for (const name of ['metasheet2-backend', 'metasheet2-web']) {
    data['/users/zensgit/packages/container/' + name] = {
      name, owner: { login: 'zensgit' }, package_type: 'container', visibility: 'private',
    }
  }
  return { data, read: endpoint => data[endpoint], protection: () => true }
}

test('before and after require the corresponding visibility, both private images and the pinned main files', () => {
  const before = inspectPrivateSwitch('before', fixture())
  assert.equal(before.automatedChecksPassed, true)
  assert.ok(before.manualChecks.includes('hostImagePull'))
  assert.equal(inspectPrivateSwitch('after', fixture('private')).automatedChecksPassed, true)
  assert.equal(inspectPrivateSwitch('after', fixture()).checks.repository, 'blocked')
  assert.equal(inspectPrivateSwitch('before', fixture('private')).checks.repository, 'blocked')
  for (const name of ['metasheet2-backend', 'metasheet2-web']) {
    const f = fixture()
    f.data['/users/zensgit/packages/container/' + name].visibility = 'public'
    assert.equal(inspectPrivateSwitch('before', f).checks.privateImages, 'blocked')
  }
})

test('reports policy drift, missing checks and stale main files without changing the repository', () => {
  const f = fixture()
  f.protection = () => false
  f.data['/repos/zensgit/metasheet2/branches/main'].protection.required_status_checks.contexts.pop()
  for (const path of files) {
    f.data['/repos/zensgit/metasheet2/contents/' + path + '?ref=' + mainSha].content = Buffer.from('old').toString('base64')
  }
  const result = inspectPrivateSwitch('before', f)
  assert.equal(result.automatedChecksPassed, false)
  for (const key of ['mainProtectionAndReviews', 'requiredChecks', 'licenseMatchesMain', 'probeMatchesMain']) {
    assert.equal(result.checks[key], 'blocked', key)
  }
})

test('unreadable facts cannot pass or expose raw CLI errors', () => {
  const unavailable = () => { throw new Error('403 internal-error-canary') }
  const result = inspectPrivateSwitch('before', { read: unavailable, protection: unavailable })
  assert.equal(result.automatedChecksPassed, false)
  assert.ok(Object.values(result.checks).every(value => value === 'unknown'))
  assert.doesNotMatch(JSON.stringify(result), /canary|403/)
  const f = fixture()
  f.protection = () => null
  assert.equal(inspectPrivateSwitch('before', f).automatedChecksPassed, false)
})

test('invalid stages exit before any GitHub operation', () => {
  const script = fileURLToPath(new URL('./private-repo-preflight.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, 'switch'], { encoding: 'utf8', env: { PATH: '' } })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /before\|after/)
})

test('CLI uses the repository policy and requires an explicitly empty ruleset bypass list', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'private-preflight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { data } = fixture()
  const base = '/repos/zensgit/metasheet2'
  const rule = { id: 42, name: 'Main pull request approvals', target: 'branch', enforcement: 'active' }
  data[base + '/branches/main/protection'] = {
    required_status_checks: { strict: false, contexts: required }, enforce_admins: { enabled: true },
  }
  data[base + '/rulesets?includes_parents=false&per_page=100'] = [rule]
  data[base + '/rules/branches/main?per_page=100'] = [{
    ruleset_id: 42, type: 'pull_request',
    parameters: {
      required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_last_push_approval: true,
    },
  }]
  const details = { ...rule, conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } } }
  data[base + '/rulesets/42'] = details

  // The real Bash policy checker and Node CLI share a local, read-only GitHub fixture.
  writeFileSync(path.join(dir, 'gh'), `#!/bin/sh
case "$*" in
  "api --hostname github.com --method GET "*) endpoint="$6" ;;
  "api -H Accept: application/vnd.github+json "*) endpoint="$4" ;;
  "api --paginate "*) endpoint="$3" ;;
  "api /repos/zensgit/metasheet2/rulesets/42") endpoint="$2" ;;
  *) exit 2 ;;
esac
jq -ec --arg endpoint "$endpoint" '.[$endpoint]' "$FIXTURE"
`, { mode: 0o755 })
  const output = path.join(dir, 'unused.json')
  const values = path.join(dir, 'data.json')
  const script = fileURLToPath(new URL('./private-repo-preflight.mjs', import.meta.url))
  for (const [actors, expected] of [[[], 'pass'], [undefined, 'unknown'], [[{ actor_type: 'RepositoryRole' }], 'blocked']]) {
    details.bypass_actors = actors
    writeFileSync(values, JSON.stringify(data))
    const result = spawnSync(process.execPath, [script, 'before'], {
      cwd: dir, encoding: 'utf8',
      env: {
        PATH: dir + path.delimiter + process.env.PATH, FIXTURE: values, OUTPUT_JSON: output,
        REPO: 'test/other', BRANCH: 'other', REQUIRED_CHECKS_CSV: 'other', REQUIRE_STRICT: 'true',
      },
    })
    assert.equal(result.status, expected === 'pass' ? 0 : 1, result.stdout + result.stderr)
    assert.equal(JSON.parse(result.stdout).checks.mainProtectionAndReviews, expected)
    assert.equal(existsSync(output), false)
  }
})

test('the production monitor retains its cadence, thresholds and private-main-only runner choice', () => {
  const workflow = yaml.load(readFileSync(new URL(files[1], root), 'utf8'))
  assert.deepEqual(workflow.on.schedule, [{ cron: '*/5 * * * *' }])
  assert.deepEqual(workflow.on.workflow_dispatch, {})
  assert.equal(workflow.env.FAIL_THRESHOLD, '3')
  assert.equal(workflow.env.RECOVERY_THRESHOLD, '2')
  assert.equal(workflow.env.HEARTBEAT_EVERY, '12')
  const runner = workflow.jobs.probe['runs-on']
  assert.match(runner, /github\.event\.repository\.private == true && github\.ref == 'refs\/heads\/main' && vars\.MS2_PROD_HEALTH_RUNNER == 'ms2-prod-health' && 'ms2-prod-health' \|\| 'ubuntu-latest'/)
  const guard = yaml.load(readFileSync(new URL('.github/workflows/docker-publish-guard.yml', root), 'utf8'))
  const step = guard.jobs.guard.steps.find(({ run }) => run?.includes('node --test'))
  assert.match(step.run, /scripts\/ops\/private-repo-preflight\.test\.mjs/)
  assert.match(step.run, /scripts\/ops\/prod-health-probe-state\.test\.mjs/)
})
