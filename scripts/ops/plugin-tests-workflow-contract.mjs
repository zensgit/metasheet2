import assert from 'node:assert/strict'
import { parseYamlDocument } from './ci-realdb-step-contract.mjs'
import { REQUIRED_SHARDS, REQUIRED_SUITES, SHARDED_SUITE, shardOutputs } from './plugin-tests-required-gate.mjs'

// The shard matrix must be exactly 1..N for the N of the one `--shard=<i>/N` command, and every shard must report
// to the gate through its own output, written by the step right after its tests.
export { SHARDED_SUITE }
export const shardPassedStep = {
  name: 'Record that this shard passed',
  id: 'shard-passed',
  run: 'echo "shard_${{ matrix.shard }}=passed" >> "$GITHUB_OUTPUT"',
}
const shardOutputLines = () => Object.keys(shardOutputs())
  .map(key => [key, `\${{ steps.shard-passed.outputs.${key} }}`])
const SHARD_COMMAND = /^pnpm --filter @metasheet\/core-backend run test --shard=\$\{\{ matrix\.shard \}\}\/([2-9])$/

export function shardsOfCommand(run) {
  const lines = String(run ?? '').split('\n').map(line => line.trim()).filter(Boolean)
  const total = lines.length === 1 ? SHARD_COMMAND.exec(lines[0]) : null
  assert.ok(total, `${SHARDED_SUITE} must run the whole suite as one unfiltered --shard=<matrix.shard>/<total> command`)
  assert.equal(Number(total[1]), REQUIRED_SHARDS, 'The required gate must ask for every shard')
  return Array.from({ length: REQUIRED_SHARDS }, (_, index) => index + 1)
}

function requiredMatrix(job, suite) {
  const sharded = (job.steps ?? []).filter(step => /--shard\b/.test(step.run ?? ''))
  if (suite !== SHARDED_SUITE) {
    assert.equal(sharded.length, 0, `${suite} has no shard matrix, so a --shard flag would drop tests`)
    return { 'node-version': ['20.x'] }
  }
  assert.equal(sharded.length, 1, `${suite} must have exactly one sharded step`)
  assert.equal(sharded[0].if, undefined, 'Every shard must run its part unconditionally')
  assert.equal(sharded[0]['continue-on-error'], undefined, 'Every shard must propagate failure')
  assert.deepEqual(job.steps[job.steps.indexOf(sharded[0]) + 1], shardPassedStep, 'Each shard reports right after its tests')
  assert.deepEqual(job.outputs, Object.fromEntries(shardOutputLines()), 'The gate reads one output per shard')
  return { 'node-version': ['20.x'], shard: shardsOfCommand(sharded[0].run) }
}

// Existing wiring guards still inspect their exact step, after proving its new job
// is an unconditional dependency of the unchanged required test (20.x) context.
export function requiredSuiteJob(workflow, suite) {
  const doc = typeof workflow === 'string' ? parseYamlDocument(workflow) : workflow
  const gate = doc.jobs?.test
  assert.ok(gate, 'Missing required test job')
  assert.deepEqual(gate.needs, [...REQUIRED_SUITES], 'Required gate must depend on every suite')
  assert.equal(gate.if, 'always()', 'Required gate must run after failure or cancellation')
  assert.equal(gate.name, undefined, 'Preserve the required test (20.x) name')
  assert.deepEqual(gate.strategy, { 'fail-fast': false, matrix: { 'node-version': ['20.x'] } })
  assert.equal(gate['continue-on-error'], undefined)
  assert.ok(REQUIRED_SUITES.includes(suite), 'Unknown required suite')
  const job = doc.jobs?.[suite]
  assert.ok(job, `Missing required suite ${suite}`)
  assert.equal(job.if, undefined, `${suite} must not be conditionally skipped`)
  assert.equal(job['continue-on-error'], undefined, `${suite} must propagate failure`)
  assert.deepEqual(job.strategy, { 'fail-fast': false, matrix: requiredMatrix(job, suite) },
    `${suite} must run its complete matrix`)
  assert.deepEqual(job.needs, ['contracts', 'permissions'].includes(suite) ? undefined : ['contracts', 'permissions'])
  return job
}

export function requiredSuiteJobBody(workflow, suite) {
  // These text-based guards also run in the Node-only Windows acceptance entry.
  // Require the literal header format instead of adding a Python dependency there.
  // The contracts job separately parses the complete document with real YAML.
  const source = workflow.replace(/\r\n/g, '\n')
  const body = id => {
    const marker = `\n  ${id}:\n`
    assert.equal(source.split(marker).length, 2, `Expected one literal ${id} job`)
    return source.split(marker)[1].split(/\n  [^\s#]/)[0]
  }
  const matrix = [
    '    strategy:', '      fail-fast: false', '      matrix:',
    '        node-version: [20.x]',
  ]
  const shardMatrixLine = text => {
    const commands = text.split('\n').filter(line => !line.trimStart().startsWith('#') && line.includes('--shard'))
    assert.equal(commands.length, 1, `${SHARDED_SUITE} must have exactly one sharded command`)
    return `        shard: [${shardsOfCommand(commands[0]).join(', ')}]`
  }
  const permissionBrowserService = [
    '    services:',
    '      permission-browser-postgres:',
    '        image: postgres:16',
    '        env:',
    '          POSTGRES_USER: postgres',
    '          POSTGRES_PASSWORD: synthetic_ci_only',
    '          POSTGRES_DB: permission_boundaries_synthetic',
    "          POSTGRES_INITDB_ARGS: '--locale=C --encoding=UTF8'",
    '        ports:',
    "          - '127.0.0.1:5433:5432'",
    '        options: >-',
    '          --health-cmd "pg_isready -U postgres -d permission_boundaries_synthetic"',
    '          --health-interval 5s',
    '          --health-timeout 5s',
    '          --health-retries 20',
  ]
  const assertHeader = (id, expected) => {
    const parts = body(id).split(/^    steps:\n/m)
    assert.equal(parts.length, 2, `${id} must have one literal steps section`)
    const header = (parts[0] + '    steps:').split('\n')
      .filter(line => line.trim() && !line.trimStart().startsWith('#'))
    assert.deepEqual(header, expected, `${id} must keep its unconditional required-gate header`)
  }
  assertHeader('test', [
    `    needs: [${REQUIRED_SUITES.join(', ')}]`, '    if: always()',
    '    runs-on: ubuntu-latest', '    timeout-minutes: 10', ...matrix, '    steps:',
  ])
  for (const id of REQUIRED_SUITES) {
    const preflight = ['contracts', 'permissions'].includes(id)
    assertHeader(id, [
      ...(preflight ? [] : ['    needs: [contracts, permissions]']),
      '    runs-on: ubuntu-22.04', `    timeout-minutes: ${preflight ? 30 : 90}`, ...matrix,
      ...(id === SHARDED_SUITE ? [shardMatrixLine(body(id)), '    outputs:',
        ...shardOutputLines().map(([key, value]) => `      ${key}: ${value}`)] : []),
      ...(id === 'runtime-db' ? permissionBrowserService : []),
      '    steps:',
    ])
  }
  assert.ok(REQUIRED_SUITES.includes(suite), 'Unknown required suite')
  return body(suite)
}
