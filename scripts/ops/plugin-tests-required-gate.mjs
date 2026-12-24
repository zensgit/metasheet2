import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

export const REQUIRED_SUITES = Object.freeze([
  'contracts', 'permissions', 'unit', 'core-backend', 'checkpoint',
  'runtime-db', 'multitable-db', 'approval-db', 'attendance-db', 'attendance-plugin-db',
])

// The one suite that is a shard matrix, and how many shards must each say that they passed. `needs` carries one
// result per job, and GitHub can report a matrix as `success` although one of its jobs was cancelled before it started.
export const SHARDED_SUITE = 'core-backend'
export const REQUIRED_SHARDS = 2
export const shardOutputs = (total = REQUIRED_SHARDS) =>
  Object.fromEntries(Array.from({ length: total }, (_, index) => [`shard_${index + 1}`, 'passed']))

export function requireSuccessfulSuites(results) {
  assert.ok(results && typeof results === 'object' && !Array.isArray(results), 'Missing suite results')
  assert.deepEqual(Object.keys(results).sort(), [...REQUIRED_SUITES].sort(), 'Incomplete suite results')
  for (const suite of REQUIRED_SUITES) {
    assert.equal(results[suite]?.result, 'success', `${suite} did not succeed`)
  }
  assert.deepEqual({ ...results[SHARDED_SUITE].outputs }, shardOutputs(), `Not every ${SHARDED_SUITE} shard passed`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireSuccessfulSuites(JSON.parse(process.env.PLUGIN_TEST_RESULTS ?? 'null'))
    console.log(`All ${REQUIRED_SUITES.length} Node 20 suites succeeded; test (20.x) passed`)
  } catch {
    // Do not echo the input environment or provider values into the check log.
    console.error('Parallel suite gate refused incomplete or unsuccessful results')
    process.exitCode = 1
  }
}
