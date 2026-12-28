import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BASELINE_REL_PATH,
  buildBaselineDocument,
  evaluateOpenCoreBoundaryRatchet,
  scanOpenCoreBoundaryCouplings,
} from '../../../../scripts/ops/open-core-boundary-ratchet.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('Phase 2 Open-Core dependency boundary ratchet guard', () => {
  it('verifies the live repository introduces zero unapproved reverse couplings from Community Core into proprietary modules', () => {
    const result = evaluateOpenCoreBoundaryRatchet({
      repoRoot,
      baselinePath: path.join(repoRoot, DEFAULT_BASELINE_REL_PATH),
    })
    expect(result.newViolations).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.currentCount).toBeLessThanOrEqual(result.baselineCount)
  })

  it('fails closed on any new proprietary import or new vertical file inside Community Core, while allowing burndown removals', () => {
    const fakeRepo = mkdtempSync(path.join(tmpdir(), 'open-core-ratchet-'))
    try {
      const coreDir = path.join(fakeRepo, 'packages/core-backend/src/multitable')
      const webCoreDir = path.join(fakeRepo, 'apps/web/src/multitable')
      mkdirSync(coreDir, { recursive: true })
      mkdirSync(webCoreDir, { recursive: true })

      // Seed 1 existing legacy coupling in baseline
      writeFileSync(
        path.join(coreDir, 'legacy.ts'),
        `import { something } from '../integration/yida-target-settings'\nexport const x = something\n`,
        'utf8',
      )
      writeFileSync(
        path.join(coreDir, 'pure.ts'),
        `// import { ignoredInComment } from '../attendance/shift'\nexport const pure = 42\n`,
        'utf8',
      )

      const baselinePath = path.join(fakeRepo, 'baseline.json')
      const initial = scanOpenCoreBoundaryCouplings(fakeRepo)
      expect(initial).toHaveLength(1)
      writeFileSync(baselinePath, JSON.stringify(buildBaselineDocument(initial), null, 2), 'utf8')

      // 1. Clean baseline passes
      expect(evaluateOpenCoreBoundaryRatchet({ repoRoot: fakeRepo, baselinePath }).ok).toBe(true)

      // 2. Adding a new import from Vue SFC core into proprietary stockPreparation fails closed
      writeFileSync(
        path.join(webCoreDir, 'Toolbar.vue'),
        `<template><div /></template>\n<script setup lang="ts">\nimport Target from '@/components/integration/stockPreparation/StockPreparationYidaTargets.vue'\n</script>\n`,
        'utf8',
      )
      const afterImport = evaluateOpenCoreBoundaryRatchet({ repoRoot: fakeRepo, baselinePath })
      expect(afterImport.ok).toBe(false)
      expect(afterImport.newViolations).toHaveLength(1)
      expect(afterImport.newViolations[0].kind).toBe('core_imports_proprietary')

      // 3. Removing the new violation and also retiring the legacy coupling passes (monotonic burndown)
      rmSync(path.join(webCoreDir, 'Toolbar.vue'))
      writeFileSync(path.join(coreDir, 'legacy.ts'), `export const x = 'decoupled'\n`, 'utf8')
      const afterDecouple = evaluateOpenCoreBoundaryRatchet({ repoRoot: fakeRepo, baselinePath })
      expect(afterDecouple.ok).toBe(true)
      expect(afterDecouple.currentCount).toBe(0)
      expect(afterDecouple.retiredLegacyEntries).toHaveLength(1)

      // 4. Adding a new proprietary vertical file directly inside multitable/ fails closed
      writeFileSync(path.join(coreDir, 'attendance-shift-bridge.ts'), `export const b = 1\n`, 'utf8')
      const afterVerticalFile = evaluateOpenCoreBoundaryRatchet({ repoRoot: fakeRepo, baselinePath })
      expect(afterVerticalFile.ok).toBe(false)
      expect(afterVerticalFile.newViolations[0].kind).toBe('vertical_file_in_core')
    } finally {
      rmSync(fakeRepo, { recursive: true, force: true })
    }
  })
})
