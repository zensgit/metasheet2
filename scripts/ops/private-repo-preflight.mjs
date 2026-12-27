import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { verifyPackageVisibility } from './docker-publish-preflight.mjs'

const repo = 'zensgit/metasheet2'
const root = new URL('../../', import.meta.url)
const checksFile = new URL('./attendance-main-required-checks.txt', import.meta.url)
const policyScript = fileURLToPath(new URL('./attendance-check-branch-protection.sh', import.meta.url))

// Use the same read-only REST and GraphQL policy checks as the production workflow.
// Never inherit a different repo, an alternate set of checks, or an output path.
function checkProtection() {
  const result = spawnSync('bash', [policyScript, '--require-main-approval-ruleset'], {
    encoding: 'utf8',
    timeout: 90_000,
    env: {
      ...process.env, GH_HOST: 'github.com', REPO: repo, BRANCH: 'main', OUTPUT_JSON: '',
      REQUIRED_CHECKS_CSV: '', REQUIRE_STRICT: 'false', REQUIRE_ENFORCE_ADMINS: 'true',
      REQUIRE_PR_REVIEWS: 'false', REQUIRE_CODE_OWNER_REVIEWS: 'false', MIN_APPROVING_REVIEW_COUNT: '1',
    },
  })
  if (result.status === 0) return result.stderr.includes('bypass_actors=none') ? true : null
  const reason = result.stderr?.match(/^\[attendance-check-branch-protection\] reason=(\w+)$/m)?.[1]
  return !reason || /API_|UNREADABLE|DEPENDENCY_MISSING/.test(reason) ? null : false
}

function readGitHub(endpoint) {
  return JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint], {
    encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
  }))
}

function sameFile(read, sha, path) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return null
  const file = read('/repos/' + repo + '/contents/' + path + '?ref=' + sha)
  if (file?.type !== 'file' || file.encoding !== 'base64' || !file.content) return null
  const installed = Buffer.from(file.content, 'base64').toString('utf8').replace(/\r\n/g, '\n')
  return installed === readFileSync(new URL(path, root), 'utf8').replace(/\r\n/g, '\n')
}

export function inspectPrivateSwitch(stage, { read = readGitHub, protection = checkProtection } = {}) {
  if (stage !== 'before' && stage !== 'after') throw new Error('INVALID_STAGE')
  const checks = {}
  function check(name, evaluate) {
    // Print only stable labels. A 403/404, missing tool or network failure is never a pass.
    try {
      const value = evaluate()
      checks[name] = value === true ? 'pass' : value === false ? 'blocked' : 'unknown'
    } catch {
      checks[name] = 'unknown'
    }
  }

  check('repository', () => {
    const metadata = read('/repos/' + repo)
    return metadata?.full_name === repo && metadata.default_branch === 'main'
      && metadata.visibility === (stage === 'before' ? 'public' : 'private')
  })
  let mainSha
  check('requiredChecks', () => {
    const branch = read('/repos/' + repo + '/branches/main')
    mainSha = branch.commit?.sha
    const contexts = branch.protection?.required_status_checks?.contexts
    const required = readFileSync(checksFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    return branch.name === 'main' && branch.protected === true && required.length > 0
      && Array.isArray(contexts) && required.every(name => contexts.includes(name))
  })
  check('mainProtectionAndReviews', protection)
  check('licenseMatchesMain', () => sameFile(read, mainSha, 'LICENSE'))
  check('probeMatchesMain', () => sameFile(read, mainSha, '.github/workflows/prod-health-probe-monitor.yml'))
  check('privateImages', () => {
    try {
      verifyPackageVisibility('private', name => read('/users/zensgit/packages/container/' + name))
      return true
    } catch (error) {
      return error.message === 'PUBLISH_PACKAGE_READ_FAILED' ? null : false
    }
  })
  return {
    stage, checks,
    automatedChecksPassed: Object.values(checks).every(result => result === 'pass'),
    manualChecks: ['privatePlan', 'actionsBudgetAndRunner', 'hostGitAccess', 'hostImagePull', 'probeDelivery'],
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || !['before', 'after'].includes(process.argv[2])) {
    console.error('Usage: node scripts/ops/private-repo-preflight.mjs before|after')
    process.exitCode = 2
  } else {
    const result = inspectPrivateSwitch(process.argv[2])
    console.log(JSON.stringify(result, null, 2))
    if (!result.automatedChecksPassed) process.exitCode = 1
  }
}
