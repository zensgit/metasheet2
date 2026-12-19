import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { suiteFiles, verifyReport } from './business-assistant-realdb.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const expected = suiteFiles()
const passing = () => ({
  success: true, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
  numFailedTestSuites: 0, numPendingTestSuites: 0, numTotalTests: expected.length, numPassedTests: expected.length,
  testResults: expected.map(name => ({ name: `/synthetic/tests/integration/${name}`, status: 'passed',
    assertionResults: [{ title: 'synthetic executed case', status: 'passed' }] })),
})

test('rejects missing DATABASE_URL before starting Vitest', () => {
  const env = { ...process.env }
  delete env.DATABASE_URL
  const child = spawnSync(process.execPath, [join(root, 'scripts/ops/business-assistant-realdb.mjs')], { env, encoding: 'utf8' })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /BUSINESS_ASSISTANT_REALDB: DATABASE_URL_REQUIRED/)
  assert.doesNotMatch(child.stdout, /RUN\s+v/)
})

test('direct use of the dedicated Vitest config also refuses a missing database', () => {
  const backend = join(root, 'packages/core-backend')
  const requireBackend = createRequire(join(backend, 'package.json'))
  const env = { ...process.env }
  delete env.DATABASE_URL
  const child = spawnSync(process.execPath, [requireBackend.resolve('vitest/vitest.mjs'), 'run',
    '--config', 'vitest.business-assistant-realdb.config.ts', '--no-cache'], {
    cwd: backend, env, encoding: 'utf8', timeout: 30000,
  })
  assert.notEqual(child.status, 0)
  assert.match(child.stderr, /BUSINESS_ASSISTANT_REALDB: DATABASE_URL is required/)
})

test('requires every current suite and rejects skipped, empty, failed or substituted results', () => {
  const dir = mkdtempSync(join(tmpdir(), 'business-assistant-report-'))
  const file = join(dir, 'report.json')
  const check = value => { writeFileSync(file, JSON.stringify(value)); return verifyReport(file, expected) }
  try {
    assert.match(check(passing()), /all passed, none skipped or todo/)
    const mutations = [
      report => { report.testResults.pop() },
      report => { report.testResults[0].name = '/synthetic/tests/integration/unrelated.test.ts' },
      report => { report.testResults[0].assertionResults = [] },
      report => { report.success = false },
      ...['skipped', 'pending', 'todo', 'failed'].map(status => report => { report.testResults[0].assertionResults[0].status = status }),
    ]
    for (const mutate of mutations) {
      const report = passing()
      mutate(report)
      assert.throws(() => check(report))
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the always-on PostgreSQL workflow migrates and invokes the zero-skip runner', () => {
  const workflow = readFileSync(join(root, '.github/workflows/business-assistant-realdb.yml'), 'utf8')
  assert.match(workflow, /merge_group:/)
  assert.match(workflow, /pull_request:/)
  assert.doesNotMatch(workflow, /\bpaths(?:-ignore)?:|continue-on-error:/)
  assert.match(workflow, /image: postgres:16/)
  assert.match(workflow, /DATABASE_URL: postgresql:/)
  assert.match(workflow, /pnpm --filter @metasheet\/core-backend db:migrate/)
  assert.match(workflow, /node scripts\/ops\/business-assistant-realdb\.mjs/)
  assert.match(workflow, /node --test scripts\/ops\/business-assistant-realdb\.test\.mjs/)
  assert.match(workflow, /node --test scripts\/ops\/qian-assistant-model-eval\.test\.mjs scripts\/ops\/qian-nlu-eval\.test\.mjs scripts\/ops\/qian-intent-review\.test\.mjs/)
  assert.match(workflow, /node --test scripts\/ops\/qian-purchase-fresh-eval\.test\.mjs/)
  assert.match(workflow, /node --test scripts\/ops\/qian-cross-system-\*\.test\.mjs scripts\/ops\/qian-purchase-comparison\.test\.mjs scripts\/ops\/qian-stock-review-config-check\.test\.mjs/)
  assert.match(workflow, /python3 -B scripts\/ops\/test_qian_cross_system_runtime\.py/)
  assert.match(workflow, /node --test scripts\/ops\/qian-model-capture\.test\.mjs scripts\/ops\/qian-model-pilot\.test\.mjs/)
  assert.match(workflow, /vitest run tests\/unit\/business-assistant-interpret\.test\.ts tests\/unit\/business-assistant-purchase-query\.test\.ts --retry=0/)
  assert.ok(workflow.includes('vitest run tests/unit/business-assistant-chat.test.ts tests/unit/ai-usage-ledger.test.ts --retry=0'))
  assert.ok(workflow.includes('vitest run tests/unit/stock-prep-model-center.test.ts tests/unit/stock-prep-model-settings.test.ts tests/unit/qian-endpoints.test.ts tests/unit/qian-model-vault.test.ts tests/unit/qian-purchase-analysis.test.ts --retry=0'))
  assert.doesNotMatch(workflow, /--execute|--approval/)
  assert.match(workflow, /node scripts\/ops\/qian-nlu-eval\.mjs --output-dir artifacts\/qian-nlu\s*\n/)
  const config = readFileSync(join(root, 'packages/core-backend/vitest.business-assistant-realdb.config.ts'), 'utf8')
  assert.match(config, /if \(!process\.env\.DATABASE_URL\?\.trim\(\)\)/)
  assert.match(config, /business-assistant-\*\.test\.ts/)
  assert.doesNotMatch(config, /setup\.integration|testNamePattern|passWithNoTests/)
})

test('the assistant UI regression files remain registered in both active web runners', () => {
  const files = [
    'multitable-assistant-follow-up.spec.ts', 'multitable-business-assistant.spec.ts',
    'qian-nlu-board.spec.ts', 'qian-nlu-follow-up.spec.ts',
    'qian-purchase-boundaries.spec.ts', 'qian-purchase-query-language.spec.ts', 'StockPreparationBoardAssistant.spec.ts',
    'stock-prep-general-chat.spec.ts',
    'stock-prep-model-center.spec.ts',
    'stock-prep-board-assistant-answers.spec.ts', 'stock-prep-board-assistant-interpret.spec.ts',
    'stock-prep-bom-review.spec.ts', 'stock-prep-change-assistant.spec.ts', 'stock-prep-follow-up-client.spec.ts',
    'stock-prep-follow-up-table.spec.ts', 'stock-prep-occurrence-review.spec.ts',
    'stock-prep-operations-assistant.spec.ts', 'stock-prep-procurement-assistant.spec.ts',
  ]
  const manifest = new Set(readFileSync(join(root, 'apps/web/scripts/run-required-web-tests.tokens'), 'utf8').split('\n'))
  for (const runner of ['apps/web/scripts/run-required-web-tests.sh', 'scripts/ops/integration-guard-run-web-specs.sh']) {
    const script = readFileSync(join(root, runner), 'utf8')
    const active = script.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n').replace(/\\\r?\n/g, ' ')
    const invocation = active.split('\n').find(line => /(?:^exec npx|^pnpm --filter @metasheet\/web exec) vitest run /.test(line))
    assert.ok(invocation, `${runner}: active invocation missing`)
    const tokens = new Set(invocation.split(/\s+/))
    for (const name of files) {
      assert.ok(tokens.has(`tests/${name}`), `${runner}: ${name} missing`)
      assert.ok(manifest.has(`tests/${name}`), `${name}: manifest entry missing`)
    }
  }
})
