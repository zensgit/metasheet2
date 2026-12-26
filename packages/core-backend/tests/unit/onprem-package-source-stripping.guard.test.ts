import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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
  'packages/core-backend/scripts/smoke-sqlserver.ts',
  'packages/core-backend/src/db/migrations/20250925_create_view_tables.sql',
  'packages/core-backend/src/db/migrations/zzzz20260318123000_formalize_meta_comments.ts',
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

  it('refuses new TypeScript source outside the two runtime exceptions', () => {
    for (const rel of ['packages/openapi/dist-sdk/client.ts', 'plugins/example/index.tsx', 'packages/core-backend/src/db/other.ts']) {
      const result = run('tar() { echo "package/' + rel + '"; }\nassert_no_non_runtime_or_sourcemap_entries archive tgz bundle')
      expect(result.status, rel).not.toBe(0)
      expect(result.stderr, rel).toContain('unexpected TypeScript sources')
    }
  })
})
