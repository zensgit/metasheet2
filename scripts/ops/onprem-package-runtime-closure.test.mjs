import { requiredSuiteJobBody } from './plugin-tests-workflow-contract.mjs'
import { inventoryFile, verifyMigrationInventory } from './onprem-migration-inventory.mjs'
import { stageCompiledRuntime } from './onprem-stage-compiled.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
function readSource(file) {
  return fs.readFileSync(path.join(repo, file), 'utf8').replaceAll('\r\n', '\n')
}

function runBash(script, root) {
  return spawnSync('bash', ['-s'], {
    env: {
      ...process.env,
      pkg_root: root.split(path.sep).join('/'),
      // Git Bash must pass literals like /manual-fields to Windows rg unchanged.
      ...(process.platform === 'win32' ? { MSYS2_ARG_CONV_EXCL: '*' } : {}),
    },
    encoding: 'utf8',
    input: script,
  })
}

function migrationFixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onprem-compiled-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const source = path.join(temp, 'source')
  const backend = path.join(temp, 'package', 'packages', 'core-backend')
  const write = (root, file, data) => {
    const dest = path.join(root, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, data)
    return dest
  }
  const impl = write(source, 'src/db/migrations/001.ts', 'export function up() {}')
  write(source, 'src/db/migrations/_shared.ts', 'export const value = 1')
  write(source, 'src/db/migrations/002.sql', 'SELECT 1;\n')
  write(source, 'src/db/migrations/_meta/applied.json', '[]\n')
  const output = write(backend, 'dist/src/db/migrations/001.js', 'exports.up = () => {}')
  write(backend, 'dist/src/db/migrations/_shared.js', 'exports.value = 1')
  const legacy = write(backend, 'migrations/003.sql', 'SELECT 2;\n')
  return { source, backend, impl, output, legacy, stage: () => stageCompiledRuntime(source, backend, 'attendance') }
}

test('staging ships live and legacy SQL, helpers and compiled migrations only', t => {
  const { source, backend, impl, stage } = migrationFixture(t)
  assert.throws(() => stageCompiledRuntime(source, source, 'attendance'), /separate package staging/)
  stage()
  assert.equal(fs.readFileSync(impl, 'utf8'), 'export function up() {}')
  assert.deepEqual(fs.readdirSync(path.join(backend, 'src/db/migrations')).sort(), ['002.sql', '_meta'])
  assert.equal(fs.readFileSync(path.join(backend, 'src/db/migrations/002.sql'), 'utf8'), 'SELECT 1;\n')
  assert.equal(fs.existsSync(path.join(backend, 'scripts/smoke-sqlserver.mjs')), false)
  verifyMigrationInventory(backend)
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(backend, inventoryFile))).files).length, 4)
})

test('staging refuses missing or stale compiled migrations, even with the right file count', t => {
  const { backend, output, stage } = migrationFixture(t)
  fs.unlinkSync(output)
  assert.throws(stage, /Compiled migration set/)
  fs.writeFileSync(output.replace('001.js', '000.js'), 'exports.up = () => {}')
  assert.throws(stage, /Compiled migration set/)
  assert.equal(fs.existsSync(path.join(backend, inventoryFile)), false)
})

test('an unexpected migration input is not silently dropped', t => {
  const { source, stage } = migrationFixture(t)
  fs.writeFileSync(path.join(source, 'src/db/migrations/new.mjs'), 'export function up() {}')
  assert.throws(stage, /Unrecognized migration input/)
})

for (const [name, change, reason] of [
  ['omitted JS', ({ output }) => fs.unlinkSync(output), /inventory mismatch/],
  ['changed SQL', ({ legacy }) => fs.appendFileSync(legacy, 'SELECT 3;'), /inventory mismatch/],
  ['added JS', ({ output }) => fs.writeFileSync(output + '.js', 'exports.down = () => {}'), /inventory mismatch/],
  ['empty JS', ({ output }) => fs.truncateSync(output), /Empty migration/],
  ['source TS', ({ backend }) => fs.writeFileSync(path.join(backend, 'src/db/migrations/a.ts'), 'export {}'), /TypeScript/],
  ['edited inventory', ({ backend }) => fs.writeFileSync(path.join(backend, inventoryFile), '{}'), /inventory mismatch/],
]) {
  test('migration inventory detects ' + name, t => {
    const files = migrationFixture(t)
    files.stage()
    change(files)
    assert.throws(() => verifyMigrationInventory(files.backend), reason)
  })
}

const closures = {
  multitable: [
    'packages/core-backend/dist/scripts/bootstrap-yida-initialization-owner.js',
    'packages/core-backend/dist/src/integration/yida-initialization-bootstrap.js',
    'plugins/plugin-integration-core/lib/yida-connection-probe.cjs',
    'packages/core-backend/dist/src/multitable/stock-preparation-manual-rows.js',
    'packages/core-backend/dist/src/multitable/stock-preparation-manual-rows-gate.js',
    'packages/core-backend/dist/src/multitable/stock-preparation-manual-row-parent-options.js',
    'plugins/plugin-integration-core/lib/stock-preparation-manual-rows.cjs',
    'packages/core-backend/src/db/migrations/20250925_create_view_tables.sql',
    'packages/core-backend/src/db/migrations/20250926_create_audit_tables.sql',
    'scripts/ops/attendance-onprem-publish-web-dist.sh',
    'scripts/ops/attendance-onprem-publish-web-dist.ps1',
    'scripts/ops/web-dist-retain-assets.mjs',
    // Batch identifier (R-65): the install client imports the scheduled-pull client by relative path.
    'scripts/ops/stock-preparation-pull-batch-install.mjs',
    'scripts/ops/stock-preparation-scheduled-pull.mjs',
    'scripts/ops/data-source-upgrade-precheck.mjs',
    'scripts/ops/ipaas-predeploy-checks.sql',
    'scripts/ops/Restore-Backup.ps1',
  ],
  attendance: [
    'scripts/ops/web-dist-retain-assets.mjs',
    'packages/mssql-readonly-utils/package.json',
    'packages/mssql-readonly-utils/index.cjs',
  ],
}

for (const [kind, requiredFiles] of Object.entries(closures)) {
  const builder = readSource(`scripts/ops/${kind}-onprem-package-build.sh`)
  const verifier = readSource(`scripts/ops/${kind}-onprem-package-verify.sh`)
  const payload = [...builder.match(/\nREQUIRED_PATHS=\(\n([\s\S]*?)\n\)/)[1].matchAll(/^  "([^"]+)"$/gm)].map(match => match[1])
  // Execute the verifier's real required-file loop, before its unrelated
  // Windows/content contracts. Full archives are exercised in the Mac rehearsal.
  const guard = verifier.match(/\nrequired=\(\n[\s\S]*?\nfor rel in "\$\{required\[@\]\}"; do\n[\s\S]*?\ndone\n/)[0]
  const files = [...guard.matchAll(/^  "([^"]+)"$/gm)].map(match => match[1])

  test(`${kind} builder includes its runtime closure`, () => {
    for (const file of requiredFiles) {
      assert.ok(payload.some(entry => file === entry || file.startsWith(entry + '/')), `builder omits ${file}`)
    }
  })

  function runGuard(omitted) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onprem-runtime-closure-'))
    try {
      for (const file of files) {
        if (file === omitted) continue
        const target = path.join(root, file)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, 'fixture\n')
      }
      return runBash('set -eu\ndie() { echo "$*" >&2; exit 1; }\n' + guard, root)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  test(`${kind} verifier required-file guard accepts complete contents`, () => {
    const result = runGuard()
    assert.equal(result.status, 0, result.stderr)
  })

  for (const file of requiredFiles) {
    test(`${kind} verifier rejects missing ${file}`, () => {
      const result = runGuard(file)
      assert.notEqual(result.status, 0, `verifier accepted missing ${file}`)
      assert.ok(result.stderr.includes(`Required package content missing: ${file}`), result.stderr)
    })
  }
}

test('runtime closure regression executes in the required Node 20 job', () => {
  const workflow = readSource('.github/workflows/plugin-tests.yml')
  const requiredJob = requiredSuiteJobBody(workflow, 'contracts')
  assert.match(requiredJob, /node-version: \[20\.x\]/)
  assert.match(requiredJob, /run: node --test scripts\/ops\/attendance-onprem-package-verify-migrations\.test\.mjs scripts\/ops\/onprem-package-runtime-closure\.test\.mjs/)
})

test('compiled YiDa bootstrap CLI smoke runs after a core-backend build in the required Node 20 job', () => {
  const workflow = readSource('.github/workflows/plugin-tests.yml')
  const requiredJob = requiredSuiteJobBody(workflow, 'unit')
  const steps = requiredJob.split('\n      - name: ').filter(step => step.includes('scripts/ops/yida-bootstrap-cli-compiled-smoke.test.mjs'))
  assert.equal(steps.length, 1, 'exactly one required step runs the compiled CLI smoke')
  const build = steps[0].indexOf('\n          pnpm --filter @metasheet/core-backend build\n')
  const smoke = steps[0].indexOf('node --test --test-reporter=tap scripts/ops/yida-bootstrap-cli-compiled-smoke.test.mjs')
  assert.ok(build > 0 && smoke > build, 'the smoke must run after the core-backend build in the same step')
  assert.ok(steps[0].indexOf("[ \"$smoke_tests\" = '# tests 1' ]") > smoke, 'the smoke step must require exactly one subtest')
  assert.ok(steps[0].indexOf("grep -Fxq 'ok 1 - compiled YiDa bootstrap CLI refuses an empty invocation as a program'") > smoke, 'the smoke step must require the named test, not just a passing file')
  assert.doesNotMatch(steps[0], /continue-on-error/)
})

// 人工补充行 content markers: files that existed before the feature must carry it. Listed here independently of
// verify.sh, so deleting a check there turns its case below red. The decoys are what real output also holds: the same
// strings in comments, in the gate module (its own definitions and a quoted route), in a sibling plugin file, in
// non-JS files under the web dist, and in the packaged verify.sh itself, which quotes every needle. None of them
// proves the feature, so a check that is loosened (quotes dropped) or widened (the plugin lib dir, the core-backend
// dist dir or the package root instead of the one file, any file under dist instead of the JS chunks) matches a decoy
// and its case turns red too.
const manualRowsMarkers = [
  ['plugins/plugin-integration-core/lib/http-routes.cjs', "'/api/integration/stock-preparation/projects/:projectNo/target/manual-rows'", 'http-routes.cjs must register the stock-prep manual-rows switch route'],
  ['packages/core-backend/dist/src/routes/univer-meta.js', "'/sheets/:sheetId/manual-rows'", 'manual-row create route (manual rows B2)'],
  ['packages/core-backend/dist/src/routes/univer-meta.js', 'resolveGenericCreateRefusal', 'generic create on stock-prep project sheets (manual rows B3)'],
  ['apps/web/dist/assets/manual-fields.js', '/manual-fields', 'manual-row edit route (manual rows B3)'],
  ['apps/web/dist/assets/target-manual-rows.js', '/target/manual-rows', 'manual-rows switch route (manual rows B4)'],
  ['packages/core-backend/dist/src/routes/univer-meta.js', "router.get('/sheets/:sheetId/manual-rows/parent-options',", 'must register the manual-row parent options route'],
  ['packages/core-backend/dist/src/routes/univer-meta.js', "router.get('/records/:recordId/manual-parent-dependents',", 'must register the manual-row parent dependents route'],
  ['apps/web/dist/assets/parent-options.js', '/manual-rows/parent-options', 'must call the manual-row parent options route'],
  ['apps/web/dist/assets/parent-dependents.js', '/manual-parent-dependents', 'must call the manual-row parent dependents route'],
]
const manualRowsDecoys = [
  ['plugins/plugin-integration-core/lib/http-routes.cjs', '//   GET  /api/integration/stock-preparation/projects/:projectNo/target/manual-rows   PULL tier'],
  ['plugins/plugin-integration-core/lib/stock-preparation-workbench-access.cjs', "    path: '/api/integration/stock-preparation/projects/:projectNo/target/manual-rows',"],
  ['packages/core-backend/dist/src/routes/univer-meta.js', '// Three session-only routes: POST /sheets/:sheetId/manual-rows (新增), POST /records/:recordId/manual-copy'],
  ['packages/core-backend/dist/src/multitable/stock-preparation-manual-rows-gate.js', 'async function resolveGenericCreateRefusal(query, sheetId, fields) {'],
  ['packages/core-backend/dist/src/multitable/stock-preparation-manual-rows-gate.js', "// the create route '/sheets/:sheetId/manual-rows' (univer-meta) calls assertManualRowsAllowed"],
  ['scripts/ops/multitable-onprem-package-verify.sh', "search_fixed_string \"'/sheets/:sheetId/manual-rows'\" \"$host_routes\""],
  ['scripts/ops/multitable-onprem-package-verify.sh', "search_fixed_string \"'/api/integration/stock-preparation/projects/:projectNo/target/manual-rows'\" \"$plugin_routes\""],
  ['scripts/ops/multitable-onprem-package-verify.sh', "search_fixed_string 'resolveGenericCreateRefusal' \"$host_routes\""],
  ['apps/web/dist/stray.txt', 'PATCH /manual-fields and GET /target/manual-rows'],
  ['packages/core-backend/dist/src/routes/univer-meta.js', '// GET /sheets/:sheetId/manual-rows/parent-options; GET /records/:recordId/manual-parent-dependents'],
  ['packages/core-backend/dist/src/routes/univer-meta.js', "// router.get('/sheets/:sheetId/manual-rows/parent-options', handler)"],
  ['packages/core-backend/dist/src/routes/univer-meta.js', "// router.get('/records/:recordId/manual-parent-dependents', handler)"],
  ['packages/core-backend/dist/src/multitable/stock-preparation-manual-row-parent-options.js', "router.get('/sheets/:sheetId/manual-rows/parent-options',"],
  ['packages/core-backend/dist/src/multitable/stock-preparation-manual-row-parent-options.js', "router.get('/records/:recordId/manual-parent-dependents',"],
  ['apps/web/dist/stray.txt', '/manual-rows/parent-options /manual-parent-dependents'],
  ['apps/web/dist/assets/parents.js.map', '{"sourcesContent":["/manual-rows/parent-options /manual-parent-dependents"]}'],
  ['apps/web/dist/assets/index.js.map', '{"sourcesContent":["// GET /target/manual-rows, PATCH /manual-fields"]}'],
]
const multitableVerifier = readSource('scripts/ops/multitable-onprem-package-verify.sh')
const manualRowsCheck = [
  multitableVerifier.match(/\nfunction search_fixed_string\(\) \{\n[\s\S]*?\n\}\n/)[0],
  multitableVerifier.match(/\nfunction search_extended_regex\(\) \{\n[\s\S]*?\n\}\n/)[0],
  multitableVerifier.match(/\nfunction verify_stock_preparation_manual_rows_contract\(\) \{\n[\s\S]*?\n\}\n/)[0],
].join('')

function runManualRowsCheck(omitted) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onprem-manual-rows-markers-'))
  try {
    const contents = new Map()
    const add = (file, line) => {
      if (!contents.has(file)) contents.set(file, ['fixture'])
      contents.get(file).push(line)
    }
    for (const [file, needle] of manualRowsMarkers) if (needle !== omitted) add(file, needle)
    for (const [file, line] of manualRowsDecoys) add(file, line)
    for (const [file, lines] of contents) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), lines.join('\n') + '\n')
    }
    const script = 'set -eu\ndie() { echo "$*" >&2; exit 1; }\nmanual_rows_status=SKIPPED\n' + manualRowsCheck
      + 'verify_stock_preparation_manual_rows_contract "$pkg_root"\necho "manual_rows_status=$manual_rows_status"\n'
    return runBash(script, root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('multitable verifier defines the manual-rows marker check once and runs it before the report', () => {
  // Counted forms: `function name` (with or without `()`) and `name()`, at line start, one-line bodies included, so a
  // later shadowing definition in any of those forms is caught.
  const definitions = multitableVerifier.match(/^[ \t]*(?:function[ \t]+verify_stock_preparation_manual_rows_contract\b|verify_stock_preparation_manual_rows_contract[ \t]*\(\))/gm) || []
  assert.equal(definitions.length, 1, 'exactly one definition')
  const calls = multitableVerifier.split('\nverify_stock_preparation_manual_rows_contract "$pkg_root"\n')
  assert.equal(calls.length, 2, 'exactly one main-flow call')
  assert.ok(calls[1].includes('\nwrite_optional_report\n'), 'the report is written after the check ran')
  assert.match(multitableVerifier, /\nmanual_rows_status="SKIPPED"\n/)
  assert.ok(multitableVerifier.includes('"      \\"status\\": \\"${manual_rows_status}\\""'), 'the JSON report carries the derived status')
})

test('multitable verifier manual-rows markers accept complete contents and report PASS', () => {
  const result = runManualRowsCheck()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'manual_rows_status=PASS')
})

for (const [file, needle, what] of manualRowsMarkers) {
  test(`multitable verifier rejects ${file} without ${needle}, decoys present`, () => {
    const result = runManualRowsCheck(needle)
    assert.notEqual(result.status, 0, `verifier accepted ${file} without ${needle}`)
    assert.ok(result.stderr.includes(what), result.stderr)
    assert.doesNotMatch(result.stdout, /manual_rows_status=PASS/)
  })
}
