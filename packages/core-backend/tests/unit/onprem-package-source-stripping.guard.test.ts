import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stageCompiledRuntime } from '../../../../scripts/ops/onprem-stage-compiled.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const helper = 'scripts/ops/onprem-package-content.sh'
const rejected = [
  'plugins/plugin-integration-core/__tests__/support/mock.cjs',
  'plugins/plugin-integration-core/SPIKE_NOTES.md',
  'plugins/plugin-integration-core/test-chain.txt',
  'plugins/plugin-elearning/lib/inline.spec.mjs',
  'packages/mssql-readonly-utils/__tests__/ts-consumer.ts',
  'packages/openapi/dist-sdk/tests/client.test.ts',
  'packages/openapi/dist-sdk/scripts/build.test.mjs',
  'scripts/ops/fixtures/integration-k3wise/rehearsal-harness.test.mjs',
  'apps/web/dist/assets/index.js.map',
  'apps/web/dist/assets/styles.css.map',
  'packages/core-backend/dist/src/index.d.ts.map',
  'packages/core-backend/dist/src/chunk.map',
  'packages/mssql-readonly-utils/node_modules/test-package/index.js',
]
const retained = [
  'plugins/plugin-integration-core/scripts/test-chain.cjs',
  'plugins/plugin-integration-core/fixtures/yida-rule-templates/material-v3.json',
  'plugins/plugin-integration-core/lib/http-routes.cjs',
  'scripts/ops/fixtures/integration-k3wise/run-mock-poc-demo.mjs',
  'scripts/ops/fixtures/integration-k3wise/gate-intake-template.json',
  'apps/web/dist/assets/index.js',
  'packages/core-backend/dist/src/routes/automation-test-run-sample.js',
  'packages/mssql-readonly-utils/index.cjs',
  'packages/openapi/dist-sdk/client.js',
  'packages/openapi/dist-sdk/client.d.ts',
  'packages/core-backend/scripts/smoke-sqlserver.mjs',
  'packages/core-backend/dist/onprem-migrations.json',
  'packages/core-backend/src/db/migrations/20250925_create_view_tables.sql',
  'packages/core-backend/dist/src/db/migrations/zzzz20260318123000_formalize_meta_comments.js',
]

describe('on-prem package contents', () => {
  let workDir: string
  beforeEach(() => { workDir = mkdtempSync(path.join(tmpdir(), 'onprem-strip-')) })
  afterEach(() => { rmSync(workDir, { recursive: true, force: true }) })

  function write(rel: string) {
    const target = path.join(workDir, 'package', rel)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, 'fixture\n')
  }

  function run(script: string) {
    const prelude = [
      'set -euo pipefail',
      'die() { echo "$*" >&2; exit 1; }',
      'source "$1"',
      'PACKAGE_ROOT="$PWD/package"',
    ].join('\n')
    return spawnSync('bash', ['-c', prelude + '\n' + script, 'test', path.join(repoRoot, helper)], {
      encoding: 'utf8', cwd: workDir,
    })
  }

  for (const product of ['multitable', 'attendance']) {
    it(product + ' prunes staging and checks both fresh archives before checksums', () => {
      const text = readFileSync(path.join(repoRoot, 'scripts/ops/' + product + '-onprem-package-build.sh'), 'utf8')
      const ordered = [
        'source "${ROOT_DIR}/' + helper + '"',
        'copy_path "$rel"',
        'node "${ROOT_DIR}/scripts/ops/onprem-stage-compiled.mjs" "$PACKAGE_ROOT" ' + product,
        'prune_non_runtime_artifacts "$PACKAGE_ROOT"',
        'assert_no_non_runtime_or_sourcemap_entries "$ARCHIVE_TGZ_TMP_PATH" tgz',
        'assert_no_non_runtime_or_sourcemap_entries "$ARCHIVE_ZIP_TMP_PATH" zip',
        'write_sha_file "$ARCHIVE_TGZ',
      ]
      let last = -1
      for (const token of ordered) {
        const pos = text.indexOf(token)
        expect(pos, token).toBeGreaterThan(last)
        last = pos
      }
    })
  }

  it('removes development files but preserves migrations, runtime fixtures and operator tools', () => {
    for (const rel of [...rejected, ...retained]) write(rel)
    const result = run('prune_non_runtime_artifacts "$PACKAGE_ROOT"')
    expect(result.status, result.stderr).toBe(0)
    for (const rel of rejected) expect(existsSync(path.join(workDir, 'package', rel)), rel).toBe(false)
    for (const rel of retained) expect(existsSync(path.join(workDir, 'package', rel)), rel).toBe(true)
  })

  it('compiles the real SQL Server CLI for the staged package and preserves its offline help', () => {
    const source = path.join(workDir, 'source')
    const backend = path.join(workDir, 'package')
    const create = (file: string, data: string) => {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, data)
    }
    const cli = 'scripts/smoke-sqlserver.ts'
    const core = path.join(repoRoot, 'packages/core-backend')
    create(path.join(source, cli), readFileSync(path.join(core, cli), 'utf8'))
    create(path.join(source, 'src/db/migrations/001.ts'), 'export function up() {}')
    create(path.join(source, 'src/db/migrations/002.sql'), 'SELECT 1;')
    create(path.join(backend, 'dist/src/db/migrations/001.js'), 'exports.up = () => {}')
    create(path.join(backend, 'migrations/003.sql'), 'SELECT 2;')
    create(path.join(backend, 'package.json'), readFileSync(path.join(core, 'package.json'), 'utf8'))
    stageCompiledRuntime(source, backend, 'multitable')
    const command = JSON.parse(readFileSync(path.join(backend, 'package.json'), 'utf8')).scripts['smoke:sqlserver']
    expect(command).toBe('node scripts/smoke-sqlserver.mjs')
    expect(existsSync(path.join(backend, cli))).toBe(false)
    expect(existsSync(path.join(source, cli))).toBe(true)
    const help = spawnSync(process.execPath, ['scripts/smoke-sqlserver.mjs', '--help'], { cwd: backend, encoding: 'utf8' })
    expect(help.status, help.stderr).toBe(0)
    expect(help.stdout).toContain('MSSQL')
  })

  for (const [format, pack] of [
    ['tgz', 'tar -czf bundle.tgz package'],
    ['zip', 'zip -qr bundle.zip package'],
  ]) {
    it('checks clean, dirty and unreadable ' + format + ' archives', () => {
      const inspect = 'assert_no_non_runtime_or_sourcemap_entries bundle.' + format + ' ' + format + ' bundle'
      for (const rel of retained) write(rel)
      const clean = run(pack + '\n' + inspect)
      expect(clean.status, clean.stderr).toBe(0)
      write('packages/mssql-readonly-utils/__tests__/nested/consumer.ts')
      const dirty = run(pack + '\n' + inspect)
      expect(dirty.status).not.toBe(0)
      expect(dirty.stderr).toContain('must not contain tests')
      writeFileSync(path.join(workDir, 'bundle.' + format), 'truncated')
      const corrupt = run(inspect)
      expect(corrupt.status).not.toBe(0)
      expect(corrupt.stderr).toContain('Cannot inspect')
    })
  }

  it('independently rejects every forbidden path even when it is the only extra entry', () => {
    for (const rel of rejected) {
      const result = run('tar() { echo "package/' + rel + '"; }\nassert_no_non_runtime_or_sourcemap_entries archive tgz bundle')
      expect(result.status, rel).not.toBe(0)
      expect(result.stderr, rel).toContain('must not contain tests')
    }
  })

  it('rejects TypeScript implementation files including the former runtime exceptions', () => {
    for (const rel of [
      'packages/openapi/dist-sdk/client.ts',
      'plugins/example/index.tsx',
      'plugins/example/local.CTS',
      'packages/core-backend/src/db/other.ts',
      'packages/core-backend/scripts/smoke-sqlserver.ts',
      'packages/core-backend/src/db/migrations/zzzz20260318123000_formalize_meta_comments.ts',
    ]) {
      const result = run('tar() { echo "package/' + rel + '"; }\nassert_no_non_runtime_or_sourcemap_entries archive tgz bundle')
      expect(result.status, rel).not.toBe(0)
      expect(result.stderr, rel).toContain('unexpected TypeScript sources')
    }
  })
})
