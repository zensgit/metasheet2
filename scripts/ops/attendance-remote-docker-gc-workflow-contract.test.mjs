import { requiredSuiteJobBody } from './plugin-tests-workflow-contract.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const workflowPath = path.join(repoRoot, '.github', 'workflows', 'attendance-remote-docker-gc-prod.yml')
const storageWorkflowPath = path.join(repoRoot, '.github', 'workflows', 'attendance-remote-storage-prod.yml')
const pluginTestsWorkflowPath = path.join(repoRoot, '.github', 'workflows', 'plugin-tests.yml')

function assertPinnedHostIdentity(raw) {
  assert.match(raw, /DEPLOY_KNOWN_HOSTS: \$\{\{ secrets\.DEPLOY_KNOWN_HOSTS \}\}/)
  assert.match(raw, /DEPLOY_KNOWN_HOSTS is required/)
  assert.match(raw, /decoded_known_hosts=.*base64 -d/)
  assert.match(raw, /ssh-ed25519\|ssh-rsa\|ecdsa-sha2\|ssh-dss/)
  assert.match(raw, /did not resolve to a recognizable key/)
  assert.match(raw, /StrictHostKeyChecking=yes/)
  assert.match(raw, /UserKnownHostsFile=\$HOME\/\.ssh\/known_hosts/)
  assert.match(raw, /GlobalKnownHostsFile=\/dev\/null/)
  assert.doesNotMatch(raw, /StrictHostKeyChecking=no/)
}

test('remote Docker GC summary caps snippets without pipefail-sensitive head pipeline', () => {
  const raw = readFileSync(workflowPath, 'utf8')

  assert.ok(raw.includes('name: Attendance Remote Docker GC (Prod)'))
  assert.ok(raw.includes('set -euo pipefail'))
  assert.ok(raw.includes('^=== DOCKER GC START ===$'))
  assert.ok(raw.includes('printing && count < 120 { print; count++ }'))
  assert.ok(!raw.includes("' \"$gc_log\" | head -n 120"))
})

// Runs the remote part of the workflow as written, with a stand-in for docker that only notes how it was called (and a sleep that does not wait).
function runRemotePart(prune) {
  const raw = readFileSync(workflowPath, 'utf8')
  const start = raw.indexOf('          remote_cmds=(')
  const list = raw.slice(start, raw.indexOf('\n          )\n', start) + '\n          )\n'.length)
  assert.ok(start > 0 && list.includes('DOCKER GC START'))
  const dir = mkdtempSync(path.join(os.tmpdir(), 'docker-gc-'))
  try {
    const calls = path.join(dir, 'calls')
    writeFileSync(path.join(dir, 'docker'), `#!/bin/bash\necho "docker $*" >> "${calls}"\n`)
    writeFileSync(path.join(dir, 'sleep'), '#!/bin/bash\n')
    for (const name of ['docker', 'sleep']) chmodSync(path.join(dir, name), 0o755)
    const run = spawnSync('bash', ['-c', `set -euo pipefail\n${list}\nprintf '%s\\n' "\${remote_cmds[@]}" | bash -s`], {
      encoding: 'utf8',
      env: { HOME: dir, PATH: `${dir}:${process.env.PATH}`, DEPLOY_PATH: dir, PRUNE: prune, SKIP_HOST_SYNC: 'true' },
    })
    const called = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []
    return { status: run.status, output: run.stdout + run.stderr, removals: called.filter(line => line !== 'docker system df') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('EXECUTABLE: each prune value removes exactly what it says, and any other value removes nothing', () => {
  assert.deepEqual(runRemotePart('false').removals, [])
  assert.deepEqual(runRemotePart('images').removals, ['docker image prune -af'])
  assert.deepEqual(runRemotePart('true').removals, ['docker system prune -af'])
  for (const value of ['', 'image', 'TRUE', 'images --volumes']) {
    const run = runRemotePart(value)
    assert.equal(run.status, 2, value)
    assert.deepEqual(run.removals, [], value)
  }
  for (const value of ['false', 'images', 'true']) assert.equal(runRemotePart(value).status, 0, value)
})

test('production Docker GC and storage health pin the deploy-host identity', () => {
  for (const target of [workflowPath, storageWorkflowPath]) {
    assertPinnedHostIdentity(readFileSync(target, 'utf8'))
  }
})

test('host identity contract is load-bearing for both production workflows', () => {
  for (const target of [workflowPath, storageWorkflowPath]) {
    const raw = readFileSync(target, 'utf8')
    assert.throws(
      () => assertPinnedHostIdentity(raw.replace('StrictHostKeyChecking=yes', 'StrictHostKeyChecking=no')),
      /input was expected not to match|did not match/,
    )
    assert.throws(
      () => assertPinnedHostIdentity(raw.replace('DEPLOY_KNOWN_HOSTS: ${{ secrets.DEPLOY_KNOWN_HOSTS }}', '')),
      /did not match/,
    )
  }
})

test('host identity contract runs in the required Node 20 test context', () => {
  const raw = readFileSync(pluginTestsWorkflowPath, 'utf8')
  const requiredJob = requiredSuiteJobBody(raw, 'contracts')
  const requiredStepStart = requiredJob.indexOf(
    '      - name: Production maintenance SSH host-identity contract (required lane)',
  )
  const requiredStepEnd = requiredJob.indexOf('\n      - name:', requiredStepStart + 1)
  assert.ok(requiredStepStart >= 0 && requiredStepEnd > requiredStepStart)
  const requiredStep = requiredJob.slice(requiredStepStart, requiredStepEnd)

  assert.match(
    requiredStep,
    /- name: Production maintenance SSH host-identity contract \(required lane\)\n        id: production-maintenance-ssh-host-identity-contract\n        if: matrix\.node-version == '20\.x'\n        run: node --test scripts\/ops\/attendance-remote-docker-gc-workflow-contract\.test\.mjs/,
  )
  assert.doesNotMatch(requiredStep, /continue-on-error:/)
})
