import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

const BUILDERS = [
  'scripts/ops/multitable-onprem-package-build.sh',
  'scripts/ops/attendance-onprem-package-build.sh',
] as const

function extractBashFunction(source: string, fnName: string): string {
  const re = new RegExp(`\\nfunction ${fnName}\\(\\) \\{[\\s\\S]*?\\n\\}\\n`)
  const match = source.match(re)
  if (!match) throw new Error(`Missing function ${fnName}`)
  return match[0]
}

describe('On-prem package source & test stripping contract (Phase 1B)', () => {
  for (const relPath of BUILDERS) {
    it(`${relPath} wires prune_non_runtime_artifacts and archive leak assertions`, () => {
      const text = readFileSync(path.join(repoRoot, relPath), 'utf8').replace(/\r\n/g, '\n')
      expect(text).toMatch(/function prune_non_runtime_artifacts\(\)/)
      expect(text).toMatch(/function assert_no_non_runtime_or_sourcemap_entries\(\)/)
      expect(text).toContain('prune_non_runtime_artifacts "$PACKAGE_ROOT"')
      expect(text).toMatch(/assert_no_non_runtime_or_sourcemap_entries "\$ARCHIVE_TGZ[A-Z_]*PATH" tgz "tgz package"/)
      expect(text).toMatch(/assert_no_non_runtime_or_sourcemap_entries "\$ARCHIVE_ZIP[A-Z_]*PATH" zip "zip package"/)
    })
  }

  it('prune_non_runtime_artifacts strips plugin __tests__, spike notes, and sourcemaps while preserving runtime fixtures and migrations', () => {
    const builder = readFileSync(path.join(repoRoot, 'scripts/ops/multitable-onprem-package-build.sh'), 'utf8').replace(/\r\n/g, '\n')
    const pruneFn = extractBashFunction(builder, 'prune_non_runtime_artifacts')
    const assertFn = extractBashFunction(builder, 'assert_no_non_runtime_or_sourcemap_entries')

    const workDir = mkdtempSync(path.join(tmpdir(), 'onprem-strip-guard-'))
    try {
      const pkgRoot = path.join(workDir, 'metasheet-pkg')
      const write = (rel: string, content = 'x\n') => {
        const full = path.join(pkgRoot, rel)
        mkdirSync(path.dirname(full), { recursive: true })
        writeFileSync(full, content, 'utf8')
      }

      // Must be stripped:
      write('plugins/plugin-integration-core/__tests__/secret.test.cjs')
      write('plugins/plugin-integration-core/SPIKE_NOTES.md')
      write('plugins/plugin-integration-core/test-chain.txt')
      write('plugins/plugin-elearning/inline.spec.mjs')
      write('apps/web/dist/assets/index.js.map')
      write('packages/core-backend/dist/src/index.js.map')
      write('packages/core-backend/dist/src/index.d.ts.map')

      // Must be preserved:
      write('plugins/plugin-integration-core/fixtures/yida-rule-templates/material-v3.json', '{"version":3}\n')
      write('plugins/plugin-integration-core/lib/http-routes.cjs')
      write('apps/web/dist/assets/index.js')
      write('packages/core-backend/dist/src/index.js')
      write('packages/core-backend/src/db/migrations/20250925_create_view_tables.sql')
      write('packages/core-backend/src/db/migrations/zzzz20260318123000_formalize_meta_comments.ts')

      // 1. Before pruning, archive assertion MUST fail closed on unstripped tgz
      const dirtyTgz = path.join(workDir, 'dirty.tgz')
      const cleanTgz = path.join(workDir, 'clean.tgz')
      const tarDirty = spawnSync('tar', ['-czf', dirtyTgz, '-C', workDir, 'metasheet-pkg'], { encoding: 'utf8' })
      expect(tarDirty.status).toBe(0)

      const checkDirty = spawnSync(
        'bash',
        ['-s'],
        {
          encoding: 'utf8',
          input: `set -euo pipefail\ndie() { echo "$*" >&2; exit 1; }\n${assertFn}\nassert_no_non_runtime_or_sourcemap_entries "${dirtyTgz}" tgz "dirty package"\n`,
        },
      )
      expect(checkDirty.status).not.toBe(0)
      expect(checkDirty.stderr).toContain('must not contain plugin test suites, internal spike notes, or sourcemap files')

      // 2. Run prune_non_runtime_artifacts and verify preserved vs stripped files
      const runPrune = spawnSync(
        'bash',
        ['-s'],
        {
          encoding: 'utf8',
          input: `set -euo pipefail\ndie() { echo "$*" >&2; exit 1; }\n${pruneFn}\nprune_non_runtime_artifacts "${pkgRoot}"\n`,
        },
      )
      expect(runPrune.status).toBe(0)

      expect(existsSync(path.join(pkgRoot, 'plugins/plugin-integration-core/__tests__'))).toBe(false)
      expect(existsSync(path.join(pkgRoot, 'plugins/plugin-integration-core/SPIKE_NOTES.md'))).toBe(false)
      expect(existsSync(path.join(pkgRoot, 'plugins/plugin-integration-core/test-chain.txt'))).toBe(false)
      expect(existsSync(path.join(pkgRoot, 'plugins/plugin-elearning/inline.spec.mjs'))).toBe(false)
      expect(existsSync(path.join(pkgRoot, 'apps/web/dist/assets/index.js.map'))).toBe(false)
      expect(existsSync(path.join(pkgRoot, 'packages/core-backend/dist/src/index.js.map'))).toBe(false)
      expect(existsSync(path.join(pkgRoot, 'packages/core-backend/dist/src/index.d.ts.map'))).toBe(false)

      expect(existsSync(path.join(pkgRoot, 'plugins/plugin-integration-core/fixtures/yida-rule-templates/material-v3.json'))).toBe(true)
      expect(existsSync(path.join(pkgRoot, 'plugins/plugin-integration-core/lib/http-routes.cjs'))).toBe(true)
      expect(existsSync(path.join(pkgRoot, 'apps/web/dist/assets/index.js'))).toBe(true)
      expect(existsSync(path.join(pkgRoot, 'packages/core-backend/src/db/migrations/zzzz20260318123000_formalize_meta_comments.ts'))).toBe(true)

      // 3. Clean archive passes assertion
      const tarClean = spawnSync('tar', ['-czf', cleanTgz, '-C', workDir, 'metasheet-pkg'], { encoding: 'utf8' })
      expect(tarClean.status).toBe(0)
      const checkClean = spawnSync(
        'bash',
        ['-s'],
        {
          encoding: 'utf8',
          input: `set -euo pipefail\ndie() { echo "$*" >&2; exit 1; }\n${assertFn}\nassert_no_non_runtime_or_sourcemap_entries "${cleanTgz}" tgz "clean package"\n`,
        },
      )
      expect(checkClean.status).toBe(0)
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })
})
