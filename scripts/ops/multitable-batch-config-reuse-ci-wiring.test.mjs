import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  REAL_DB_STEP_IDS, isQuotedInTestExclude, requireExecutableRealDbStep,
  wholeFileVitestArgs,
} from './ci-realdb-step-contract.mjs'
import { requiredSuiteJob } from './plugin-tests-workflow-contract.mjs'
import { allVitestTokens } from './required-web-lane-exec-block.mjs'

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
const workflow = read('.github/workflows/plugin-tests.yml')
const config = read('packages/core-backend/vitest.config.ts')
const files = [
  'tests/integration/multitable-batch-push.db.test.ts',
  'tests/integration/multitable-batch-migration.db.test.ts',
  'tests/integration/multitable-batch-config-proposals.db.test.ts',
  'tests/integration/multitable-batch-config-reuse.db.test.ts',
  'tests/integration/multitable-batch-config-locks.db.test.ts',
  'tests/integration/multitable-batch-workflow-links.db.test.ts',
  'tests/integration/multitable-automation-batch.db.test.ts',
]

function assertDatabaseWiring(wf, cfg) {
  const step = requireExecutableRealDbStep(wf, REAL_DB_STEP_IDS.multitable)
  assert.equal(step.env.EXPECT_DB, '1', 'the real-DB lane must fail if its database is missing')
  const executed = wholeFileVitestArgs(step)
  for (const file of files) {
    assert.ok(isQuotedInTestExclude(cfg, file), `${file} must be excluded from the no-DB run`)
    assert.equal(executed.filter(value => value === file).length, 1, `${file} must execute once as a whole file`)
  }
}

test('batch configuration reuse and existing batch behavior execute against real PostgreSQL', () => {
  assertDatabaseWiring(workflow, config)
})

test('removing any new real-DB file from the executable step fails the contract', () => {
  for (const file of files.slice(2)) {
    const changed = workflow.replace(`${file} \\\n`, '')
    assert.notEqual(changed, workflow)
    assert.throws(() => assertDatabaseWiring(changed, config), /must execute once/)
  }
})

test('leaving a real-DB suite in the no-DB run cannot count as acceptance', () => {
  const changed = config.replace(`'${files[3]}'`, "'tests/removed.ts'")
  assert.notEqual(changed, config)
  assert.throws(() => assertDatabaseWiring(workflow, changed), /excluded from the no-DB run/)
})

test('the required contracts job executes this guard and propagates failures', () => {
  const job = requiredSuiteJob(workflow, 'contracts')
  const matches = job.steps.filter(step => step.id === 'batch-config-reuse-ci-contract')
  assert.equal(matches.length, 1)
  assert.equal(matches[0].if, undefined)
  assert.equal(matches[0]['continue-on-error'], undefined)
  assert.equal(matches[0].run, 'node --test scripts/ops/multitable-batch-config-reuse-ci-wiring.test.mjs')
})

test('the required web lane executes the configuration reuse behavior spec', () => {
  const tokens = allVitestTokens(read('apps/web/scripts/run-required-web-tests.sh'))
  assert.ok(tokens.has('multitable-batch-config-reuse'))
})
