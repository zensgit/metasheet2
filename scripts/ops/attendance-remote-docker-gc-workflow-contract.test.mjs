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

const version = digit => digit.repeat(40)
// name, image id, number of registry digests, used by a container
const HOST_IMAGES = [
  [`ghcr.io/owner/metasheet2-backend:${version('1')}`, 'sha256:running', 1, true],
  [`ghcr.io/owner/metasheet2-web:${version('1')}`, 'sha256:stopped', 1, true],
  [`ghcr.io/owner/metasheet2-backend:${version('2')}`, 'sha256:old-backend', 1, false],
  [`ghcr.io/owner/metasheet2-web:${version('2')}`, 'sha256:old-web', 1, false],
  [`ghcr.io/owner/metasheet2-backend:${version('3')}`, 'sha256:built-here', 0, false],
  ['ghcr.io/owner/metasheet2-backend:latest', 'sha256:moving-tag', 1, false],
  ['ghcr.io/owner/other-backend:1.0', 'sha256:other', 1, false],
  ['local-tool:dev', 'sha256:local-tool', 0, false],
]

// Runs the remote part of the workflow as written, with a stand-in for docker that knows the images above and
// notes what it is told to remove (and a sleep that does not wait).
function runRemotePart(prune, { failing = '' } = {}) {
  const raw = readFileSync(workflowPath, 'utf8')
  const start = raw.indexOf('          remote_cmds=(')
  const list = raw.slice(start, raw.indexOf('\n          )\n', start) + '\n          )\n'.length)
  assert.ok(start > 0 && list.includes('DOCKER GC START'))
  const dir = mkdtempSync(path.join(os.tmpdir(), 'docker-gc-'))
  try {
    const removals = path.join(dir, 'removals')
    const lines = rows => rows.length ? `printf '%s\\n' ${rows.map(row => `'${row}'`).join(' ')}` : ':'
    writeFileSync(path.join(dir, 'docker'), `#!/bin/bash
case "$*" in
  'system df') ;;
  ${failing ? `'${failing}'*) exit 1 ;;` : ''}
  'ps -aq --no-trunc') ${lines(HOST_IMAGES.filter(image => image[3]).map(image => `container-of-${image[1]}`))} ;;
  'inspect -f {{.Image}} '*) shift 3; for id in "$@"; do echo "\${id#container-of-}"; done ;;
  'image ls --no-trunc --format {{.Repository}}:{{.Tag}} {{.ID}}') ${lines(HOST_IMAGES.map(image => `${image[0]} ${image[1]}`))} ;;
  'image inspect -f {{len .RepoDigests}} '*) case "$5" in ${HOST_IMAGES.map(image => `'${image[0]}') echo ${image[2]} ;;`).join(' ')} esac ;;
  *) echo "docker $*" >> "${removals}" ;;
esac
`)
    writeFileSync(path.join(dir, 'sleep'), '#!/bin/bash\n')
    for (const name of ['docker', 'sleep']) chmodSync(path.join(dir, name), 0o755)
    const run = spawnSync('bash', ['-c', `set -euo pipefail\n${list}\nprintf '%s\\n' "\${remote_cmds[@]}" | bash -s`], {
      encoding: 'utf8',
      env: { HOME: dir, PATH: `${dir}:${process.env.PATH}`, DEPLOY_PATH: dir, PRUNE: prune, SKIP_HOST_SYNC: 'true' },
    })
    return { status: run.status, removals: existsSync(removals) ? readFileSync(removals, 'utf8').trim().split('\n') : [] }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('EXECUTABLE: prune=images removes only old MetaSheet versions that no container uses and that can be downloaded again', () => {
  assert.deepEqual(runRemotePart('images'), { status: 0, removals: [
    `docker image rm ghcr.io/owner/metasheet2-backend:${version('2')}`,
    `docker image rm ghcr.io/owner/metasheet2-web:${version('2')}`,
  ] })
  // Without the list of images in use, nothing is known to be unused.
  for (const failing of ['ps -aq', 'inspect -f']) {
    const run = runRemotePart('images', { failing })
    assert.notEqual(run.status, 0, failing)
    assert.deepEqual(run.removals, [], failing)
  }
  // A version that cannot be removed does not keep the others, and the run is reported as failed.
  assert.notEqual(runRemotePart('images', { failing: `image rm ghcr.io/owner/metasheet2-backend:${version('2')}` }).status, 0)
})

test('EXECUTABLE: false removes nothing, true is the full cleanup, and any other value stops', () => {
  assert.deepEqual(runRemotePart('false'), { status: 0, removals: [] })
  assert.deepEqual(runRemotePart('true'), { status: 0, removals: ['docker system prune -af'] })
  for (const value of ['', 'image', 'TRUE', 'images --volumes']) assert.deepEqual(runRemotePart(value), { status: 2, removals: [] }, value)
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
