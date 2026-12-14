import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { summarize, traceSteps } from '../../apps/web/fullstack-verification/report.mjs'

const yaml = createRequire(import.meta.url)('js-yaml')
const root = fileURLToPath(new URL('../../', import.meta.url))
const web = join(root, 'apps/web')
const read = path => readFileSync(join(root, path), 'utf8')
const config = 'playwright.tasks-fullstack.config.ts'
const folder = 'fullstack-verification'
const workflow = '.github/workflows/tasks-fullstack-browser.yml'
const source = read(workflow)
const { on, permissions, jobs: { browser: job } } = yaml.load(source)
const projects = ['chromium', 'firefox', 'webkit']
const output = 'apps/web/verification-output/_tasks-fullstack'
const files = readdirSync(join(web, folder), { recursive: true }).map(path => path.replaceAll('\\', '/'))

function list(name) {
  const cli = createRequire(join(web, 'package.json')).resolve('@playwright/test/cli')
  const env = { ...process.env, CI: '1' }
  delete env.PLAYWRIGHT_JSON_OUTPUT_NAME
  delete env.PLAYWRIGHT_JSON_OUTPUT_FILE
  const result = spawnSync(process.execPath, [cli, 'test', '--config', name, '--list', '--reporter=json'], {
    cwd: web, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })
  assert.equal(result.status, 0, name + ' --list failed\n' + result.stderr)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(report.errors, [])
  assert.ok(report.suites.length > 0)
  return report
}

function specs(suite) {
  return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specs)]
}

const listing = list(config)
const disk = files.filter(path => path.endsWith('.spec.ts')).sort()

test('each browser collects the entire spec set and the two harnesses collect none of it', () => {
  assert.ok(disk.length > 0)
  for (const file of disk) assert.match(basename(file), /^tasks-fullstack-.*\.spec\.ts$/)
  assert.equal(listing.config.rootDir.replaceAll('\\', '/').split('/').at(-1), folder)
  assert.deepEqual(listing.config.projects.map(p => p.name), projects)
  const entries = specs(listing)
  for (const project of projects) {
    const files = entries.filter(spec => spec.tests.some(t => t.projectName === project)).map(spec => spec.file)
    assert.deepEqual([...new Set(files)].sort(), disk)
    assert.equal(files.filter(file => file === 'tasks-fullstack-handler.spec.ts').length, 1)
    assert.equal(files.filter(file => file === 'tasks-fullstack-access.spec.ts').length, 1)
    assert.equal(files.filter(file => file === 'tasks-fullstack-decision.spec.ts').length, 1)
  }
  for (const other of ['playwright.tasks-verification.config.ts', 'playwright.verification.config.ts']) {
    for (const spec of specs(list(other))) {
      assert.ok(!disk.includes(basename(spec.file)) && !spec.file.includes(folder))
    }
  }
})

test('no path in this lane is selected by the required Vitest filters', () => {
  const tokens = read('apps/web/scripts/run-required-web-tests.tokens').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  assert.ok(tokens.length > 0)
  for (const file of files) {
    const path = folder + '/' + file
    assert.equal(tokens.find(token => path.includes(token)), undefined, path)
  }
})

test('serial first attempts only, with a separate strict Vite port and real API', () => {
  const text = read('apps/web/' + config)
  assert.deepEqual([...text.matchAll(/\bretries:\s*([^,\n]+)/g)].map(m => m[1]), ['0'])
  assert.equal(listing.config.workers, 1)
  assert.match(text, /workers:\s*1,/)
  assert.match(text, /fullyParallel:\s*false/)
  assert.match(text, /--strictPort/)
  assert.match(text, /VITE_API_URL: process\.env\.TASKS_TEST_API_URL/)
  assert.match(text, /reuseExistingServer: !process\.env\.CI/)
  assert.match(text, /trace: process\.env\.CI \? 'retain-on-failure'/)
  assert.match(text, /globalSetup: '\.\/fullstack-verification\/setup\.ts'/)
  const port = /const PORT = (\d+)/.exec(text)?.[1]
  assert.ok(port)
  for (const file of readdirSync(web).filter(file => /^playwright.*\.config\.ts$/.test(file) && file !== config)) {
    assert.notEqual(port, /const port = (\d+)/i.exec(read('apps/web/' + file))?.[1], file)
  }
})

test('workflow only triggers for this lane or dispatch, with read-only access and no notifications', () => {
  assert.deepEqual(permissions, { contents: 'read' })
  assert.deepEqual(on, {
    workflow_dispatch: null,
    pull_request: { paths: [
      workflow, 'apps/web/' + config, 'apps/web/tsconfig.verification-tasks-fullstack.json',
      'apps/web/fullstack-verification/**', 'scripts/ops/tasks-fullstack-seed.mjs',
      'scripts/ops/tasks-fullstack-browser-ci-wiring.test.mjs',
    ] },
  })
  assert.doesNotMatch(source, /continue-on-error|secrets\s*[.\[]|TASKS_(SCHEDULER|NOTIFICATION_)/i)
  assert.equal(job['runs-on'], 'ubuntu-24.04')
  assert.ok(job['timeout-minutes'] > 0)
  assert.equal(job.services.postgres.image, 'postgres:16')
  assert.match(job.services.postgres.options, /--health-cmd .*pg_isready/)
  assert.match(job.env.DATABASE_URL, /@127\.0\.0\.1:5432\/tasks_fullstack_test$/)
  assert.match(job.env.TASKS_TEST_API_URL, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(job.env.OUTPUT, output)
})

test('install, check, migrate, wait for health, seed, walk and verify in order without filters', () => {
  const [checkout, project, node, pnpm, npmrc, install, wiring, types, credentials, migrate, start, health,
    seed, browsers, walk, verify, upload] = job.steps
  assert.equal(job.steps.length, 17)
  for (const step of job.steps.slice(0, -2)) {
    if (step !== project) assert.equal(step.if, undefined)
  }
  assert.equal(project.if, [
    "github.event_name == 'pull_request'",
    "&& github.event.pull_request.draft == true",
    "&& github.event.pull_request.head.repo.full_name == github.repository",
    "&& ((github.event.pull_request.number == 7225 && github.base_ref == 'codex/tasks-fullstack-browser-20261213')",
    "|| (github.event.pull_request.number == 7230 && github.base_ref == 'codex/task-line-b1-browser-20261214')",
    "|| (github.event.pull_request.number == 7235 && github.base_ref == 'codex/task-line-b3-browser-20261214')",
    "|| (github.head_ref == 'codex/task-line-decision-e2e-20261214' && github.base_ref == 'codex/task-line-b5-browser-20261214'))",
  ].join(' '))
  assert.equal(checkout.uses, 'actions/checkout@v4')
  assert.deepEqual(project.env, {
    WORK_BASE: '35d39d477fa877b0259c31791a295f2dca3fc1da',
    WORK_HEAD: 'c967e5936e62c907760c113548ac2b255cdc22a8',
    HANDLER_HEAD: 'd8e6d68084d3aa13bd59fefc9db5a6aa204a0746',
    QUICK_BASE: '35d39d477fa877b0259c31791a295f2dca3fc1da',
    QUICK_HEAD: 'f8aaf31e11ee2ebbd0fd79c55a99428b73d0cfe6',
    DECISION_HEAD: '98b7336a399512c13fdd48fa7937fd816b19f3b7',
    REVIEWED_TREE: 'f4f4bbced3f9738ea6c424763352b57c549dc68c',
  })
  assert.deepEqual(project.run.trim().split('\n'), [
    'git fetch --no-tags --depth=1 origin "$WORK_BASE" "$WORK_HEAD" "$HANDLER_HEAD" "$QUICK_BASE" "$QUICK_HEAD" "$DECISION_HEAD"',
    'work="$(git merge-tree --write-tree --merge-base="$WORK_BASE" "$WORK_HEAD" "$HANDLER_HEAD")"',
    'quick="$(git merge-tree --write-tree --merge-base="$QUICK_BASE" "$work" "$QUICK_HEAD")"',
    'tree="$(git merge-tree --write-tree --merge-base="$QUICK_BASE" "$quick" "$DECISION_HEAD")"',
    'test "$tree" = "$REVIEWED_TREE"',
    'git restore --source="$tree" --worktree -- apps/web/src packages/core-backend/src',
  ])
  assert.equal(node.uses, 'actions/setup-node@v4')
  assert.equal(node.with['node-version'], '20.x')
  assert.equal(pnpm.uses, 'pnpm/action-setup@v4')
  assert.deepEqual(pnpm.with, { version: '10.16.1', run_install: false })
  assert.match(npmrc.run, /NPM_CONFIG_USERCONFIG=.*empty-npmrc/)
  assert.equal(install.run, 'pnpm install --frozen-lockfile')
  assert.equal(wiring.run, 'node --test scripts/ops/tasks-fullstack-browser-ci-wiring.test.mjs')
  assert.equal(types.run, 'pnpm --filter @metasheet/web exec vue-tsc --noEmit -p tsconfig.verification-tasks-fullstack.json')
  assert.match(credentials.run, /for name in JWT_SECRET TASKS_TEST_PASSWORD; do[\s\S]*openssl rand -hex \d+[\s\S]*::add-mask::\$value[\s\S]*GITHUB_ENV/)
  assert.equal(migrate.run, 'pnpm --filter @metasheet/core-backend db:migrate')
  const db = yaml.load(read('.github/workflows/tasks-realdb.yml')).jobs['tasks-realdb']
  const exclude = db.steps.find(step => step.env?.MIGRATION_EXCLUDE).env.MIGRATION_EXCLUDE
  assert.equal(migrate.env.MIGRATION_EXCLUDE, exclude)
  assert.deepEqual(start.env, {
    TASKS_ENABLED: 'true', RBAC_BYPASS: 'false', RBAC_TOKEN_TRUST: 'false', RBAC_OPTIONAL: '',
    SKIP_PLUGINS: 'true', DISABLE_WORKFLOW: 'true', DISABLE_EVENT_BUS: 'true',
  })
  assert.match(start.run, /export PORT=.*TASKS_TEST_API_URL/)
  assert.match(start.run, /pnpm --filter @metasheet\/core-backend dev:core > "\$OUTPUT\/backend\.log" 2>&1 &/)
  assert.match(health.run, /for _ in \{1\.\.\d+\}[\s\S]*curl --fail .*--max-time \d+ .*TASKS_TEST_API_URL\/health.*exit 0[\s\S]*done\s+exit 1\s*$/)
  assert.deepEqual(seed.run.trim().split('\n'), [
    'node apps/web/fullstack-verification/seed-users.mjs',
    'node scripts/ops/tasks-fullstack-seed.mjs',
  ])
  assert.equal(browsers.run, 'pnpm --filter @metasheet/web exec playwright install --with-deps chromium firefox webkit')
  assert.equal(walk.run, 'pnpm --filter @metasheet/web exec playwright test --config ' + config + ' --reporter=json > "$OUTPUT/walk.log" 2>&1')
  assert.equal(walk.env.PLAYWRIGHT_JSON_OUTPUT_NAME, '$' + '{{ github.workspace }}/' + output + '/report.json')
  assert.equal(verify.run, 'node apps/web/fullstack-verification/report.mjs')
  assert.equal(verify.if, 'always()')
  assert.equal(Number(verify.env.EXPECTED), specs(listing).flatMap(spec => spec.tests).length)
  assert.equal(upload.uses, 'actions/upload-artifact@v4')
  assert.equal(upload.if, 'always()')
  assert.deepEqual(upload.with.path.trim().split('\n'), [
    output + '/summary.json', output + '/results/**/tasks-fullstack-*.png',
  ])
})

test('every listed case needs one clean pass per browser, and failures never echo input', () => {
  const report = structuredClone(listing)
  const tests = specs(report).flatMap(spec => spec.tests)
  const count = tests.length
  report.stats = { expected: count, skipped: 0, unexpected: 0, flaky: 0 }
  for (const t of tests) {
    t.status = 'expected'
    t.results = [{ status: 'passed', retry: 0 }]
  }
  assert.ok(summarize(report, count).passed)
  assert.equal(summarize(report, count + 1).passed, false)
  for (const key of ['skipped', 'unexpected', 'flaky']) {
    assert.equal(summarize({ ...report, stats: { ...report.stats, [key]: 1 } }, count).passed, false)
  }
  const error = summarize({ ...report, errors: [{ message: 'private-data' }] }, count)
  assert.equal(error.passed, false)
  assert.ok(!JSON.stringify(error).includes('private-data'))
  assert.deepEqual(traceSteps([
    { type: 'before', method: 'pw:api', params: { password: 'private-data' }, stack: [{ line: 25 }] },
    { type: 'after', error: { message: 'private-data' } },
    { type: 'before', method: 'private-data', stack: [{ line: 'private-data' }] },
  ]), [{ action: 'pw:api', line: 25 }, { action: 'failed' }])
  const original = structuredClone(tests[0])
  for (const change of [
    { results: [] }, { results: [...original.results, ...original.results] },
    { results: [{ status: 'passed', retry: 1 }] }, { results: [{ status: 'failed', retry: 0 }] },
    { status: 'skipped' }, { expectedStatus: 'failed' }, { projectName: tests[0].projectName === 'firefox' ? 'webkit' : 'firefox' },
  ]) {
    Object.assign(tests[0], original, change)
    assert.equal(summarize(report, count).passed, false)
  }
})

test('only the disposable browser fixture inserts users and memberships, with HTTP-only grants', () => {
  const fixture = read('apps/web/fullstack-verification/seed-users.mjs')
  const grants = read('scripts/ops/tasks-fullstack-seed.mjs')
  const writes = /\b(?:INSERT INTO|UPDATE|DELETE FROM|TRUNCATE)\s+\w+/gi
  assert.deepEqual(fixture.match(writes), ['INSERT INTO users', 'INSERT INTO user_orgs'])
  assert.equal(fixture.match(/client\.query\(/g)?.length, 2)
  assert.doesNotMatch(grants, writes)
  assert.doesNotMatch(grants, /seed-users|createRequire|['"]pg['"]/)
  assert.match(grants, /send\('POST', '\/api\/roles'/)
  assert.match(grants, /\/roles\/assign/)
  assert.match(grants, /\/namespaces\/tasks\/admission/)
})

test('the grant targets come only from the synthetic organization prefix', async () => {
  const { fixtureAccounts } = await import('../../apps/web/fullstack-verification/seed-config.mjs')
  const orgId = 'tf_0123456789ab'
  const accounts = fixtureAccounts(orgId)
  const handler = read('apps/web/' + folder + '/tasks-fullstack-handler.spec.ts')
  assert.ok(handler.includes('`handler_${browserName}`'))
  assert.doesNotMatch(handler, /signin_|B3_VARIANT|B3_CAPTURE/)
  assert.match(handler, /__APPROVAL_MOCK__.*value: false/)
  const decision = read('apps/web/' + folder + '/tasks-fullstack-decision.spec.ts')
  assert.ok(decision.includes('`decision_${browserName}`'))
  assert.doesNotMatch(decision, /signin_|B4_CAPTURE/)
  assert.match(decision, /__APPROVAL_MOCK__.*value: false/)
  const access = read('apps/web/' + folder + '/tasks-fullstack-access.spec.ts')
  assert.match(access, /account\('paging'\)/)
  assert.doesNotMatch(access, /route\.fulfill|role_only|signin_/)
  const names = ['member_a', 'member_b', 'signin_chromium', 'signin_firefox', 'signin_webkit', 'handler_chromium', 'handler_firefox', 'handler_webkit', 'paging', 'decision_chromium', 'decision_firefox', 'decision_webkit', 'role_only', 'no_role', 'admin']
  assert.deepEqual(Object.keys(accounts).sort(), names.sort())
  for (const name of names) {
    const id = orgId + '_' + name
    assert.deepEqual(accounts[name], { id, email: id + '@tasks-fullstack.test' })
  }
  for (const invalid of [null, [orgId], 'other', orgId + '/extra']) {
    assert.throws(() => fixtureAccounts(invalid), /Invalid synthetic organization/)
  }
})

test('both seed steps reject absent configuration and non-test targets before connecting', () => {
  const valid = {
    DATABASE_URL: 'postgresql://127.0.0.1/tasks_fullstack_test',
    TASKS_TEST_API_URL: 'http://127.0.0.1:1234', TASKS_TEST_PASSWORD: 'private-data',
  }
  for (const override of [
    ...Object.keys(valid).map(key => ({ [key]: '' })),
    { DATABASE_URL: 'postgresql://127.0.0.1/another' },
    { DATABASE_URL: 'postgresql://127.0.0.1/tasks_fullstack_test?host=example.invalid' },
    { DATABASE_URL: 'postgresql://example.invalid/tasks_fullstack_test' },
    { TASKS_TEST_API_URL: 'https://example.invalid' },
    { TASKS_TEST_API_URL: 'http://127.0.0.1/api' },
  ]) {
    for (const file of ['apps/web/fullstack-verification/seed-users.mjs', 'scripts/ops/tasks-fullstack-seed.mjs']) {
      const result = spawnSync(process.execPath, [file], {
        cwd: root, encoding: 'utf8', env: { ...valid, ...override },
      })
      assert.equal(result.status, 1)
      assert.equal(result.stderr.trim(), 'Tasks full-stack seed failed while checking the local test configuration.')
    }
  }
})
