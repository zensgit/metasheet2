#!/usr/bin/env node
/**
 * Phase 2 Open-Core Dependency Boundary Ratchet Guard.
 *
 * Enforces the one-way dependency rule for MetaSheet's Community Core (CE) vs.
 * Enterprise / Industry Edition (EE):
 *   - Enterprise & Industry modules MAY depend on Community Core and `@metasheet/sdk`.
 *   - Community Core (`multitable`, `formula`, `collab`, `rbac` in backend & web)
 *     MUST NOT add any new reverse imports into proprietary modules (`attendance`,
 *     `elearning`, `after-sales`, `integration`, `plm`, `stock-preparation`, `yida`,
 *     `k3`, or enterprise directory providers `dingtalk` / `wecom` / `feishu`), nor
 *     add new proprietary vertical files inside Community Core directories.
 *
 * Existing legacy couplings are frozen in `open-core-boundary-ratchet-baseline.json`
 * as a strict upper-bound allowlist:
 *   - Any NEW coupling edge fails closed in CI.
 *   - Removing a legacy coupling edge passes (monotonic burndown) and reports the
 *     retired entries ready to be pruned via `--write-baseline`.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..')
export const DEFAULT_BASELINE_REL_PATH = 'scripts/ops/open-core-boundary-ratchet-baseline.json'

export const COMMUNITY_CORE_ROOTS = Object.freeze([
  'packages/core-backend/src/multitable',
  'packages/core-backend/src/formula',
  'packages/core-backend/src/collab',
  'packages/core-backend/src/rbac',
  'apps/web/src/multitable',
])

const SOURCE_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs|vue)$/u
const TEST_FILE_RE = /(?:\.(?:test|spec|cases)\.(?:ts|tsx|js|mjs|cjs)$|\/__tests__\/)/u

// Filename markers that denote a proprietary vertical file still living inside a Core directory.
const PROPRIETARY_FILENAME_RE = /(?:^|[-_/])(stock[-_]?prep(?:aration)?|attendance|elearning|after[-_]?sales|yida|k3(?:wise)?|plm)(?:[-_.]|[A-Z]|$)/iu

// Resolved path / specifier markers that denote reaching into an Enterprise/Industry domain.
const PROPRIETARY_TARGET_PATTERNS = Object.freeze([
  { domain: 'attendance', re: /(?:^|\/)(?:attendance|plugin-attendance)(?:\/|$|-)/iu },
  { domain: 'elearning', re: /(?:^|\/)(?:elearning|plugin-elearning)(?:\/|$|-)/iu },
  { domain: 'after_sales', re: /(?:^|\/)(?:after-sales|afterSales|plugin-after-sales)(?:\/|$|-)/iu },
  { domain: 'integration', re: /(?:^|\/)(?:integration|plugin-integration-core)(?:\/|$)/iu },
  { domain: 'enterprise_directory', re: /(?:^|\/)integrations\/(?:dingtalk|wecom|feishu)(?:\/|$)/iu },
  { domain: 'plm', re: /(?:^|\/)plm(?:\/|$|-|[A-Z])/u },
  { domain: 'stock_prep', re: /(?:^|\/)(?:stockPreparation|stock-preparation|stock-prep|StockPrep)/u },
  { domain: 'yida', re: /(?:^|\/)(?:yida|Yida)/u },
  { domain: 'k3_erp', re: /(?:^|\/)(?:k3|k3Wise|k3-wise)/iu },
])

function toPosix(p) {
  return p.split(path.sep).join('/')
}

function walkRuntimeFiles(absDir, repoRoot, acc = []) {
  if (!existsSync(absDir)) return acc
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const full = path.join(absDir, entry.name)
    const rel = toPosix(path.relative(repoRoot, full))
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue
      walkRuntimeFiles(full, repoRoot, acc)
    } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name) && !TEST_FILE_RE.test(rel)) {
      acc.push(rel)
    }
  }
  return acc
}

function stripCommentsPreserveStrings(source) {
  // Lightweight comment stripper avoiding false positives on commented-out import lines
  // while keeping string literals intact.
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu,
    (match, strLiteral) => (strLiteral ? strLiteral : ' '),
  )
}

export function extractModuleSpecifiers(sourceText, isVue = false) {
  let code = sourceText
  if (isVue) {
    const blocks = [...sourceText.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)]
    code = blocks.map((m) => m[1]).join('\n')
  }
  const stripped = stripCommentsPreserveStrings(code)
  const specs = new Set()

  // Static import/export ... from '...' and side-effect import '...'
  const staticRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gu
  for (const m of stripped.matchAll(staticRe)) {
    if (m[1]) specs.add(m[1].trim())
  }

  // Dynamic import('...') and require('...')
  const callRe = /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/gu
  for (const m of stripped.matchAll(callRe)) {
    if (m[1]) specs.add(m[1].trim())
  }

  return [...specs].sort()
}

function resolveSpecifierTarget(fromRelFile, specifier) {
  if (specifier.startsWith('.')) {
    const baseDir = path.posix.dirname(fromRelFile)
    return path.posix.normalize(path.posix.join(baseDir, specifier))
  }
  if (specifier.startsWith('@/')) {
    // apps/web Vite '@' alias -> apps/web/src/
    return path.posix.normalize(`apps/web/src/${specifier.slice(2)}`)
  }
  return specifier
}

function classifyProprietaryTarget(resolvedTarget) {
  for (const { domain, re } of PROPRIETARY_TARGET_PATTERNS) {
    if (re.test(resolvedTarget)) return domain
  }
  return null
}

export function scanOpenCoreBoundaryCouplings(repoRoot = DEFAULT_REPO_ROOT, coreRoots = COMMUNITY_CORE_ROOTS) {
  const couplings = []

  for (const coreRoot of coreRoots) {
    const files = walkRuntimeFiles(path.join(repoRoot, coreRoot), repoRoot)
    for (const relFile of files) {
      const baseName = path.posix.basename(relFile)
      const nameMatch = baseName.match(PROPRIETARY_FILENAME_RE)
      if (nameMatch) {
        couplings.push({
          kind: 'vertical_file_in_core',
          file: relFile,
          target: `<filename:${nameMatch[1].toLowerCase()}>`,
          domain: nameMatch[1].toLowerCase(),
        })
      }

      const raw = readFileSync(path.join(repoRoot, relFile), 'utf8')
      const specifiers = extractModuleSpecifiers(raw, relFile.endsWith('.vue'))
      for (const specifier of specifiers) {
        const resolved = resolveSpecifierTarget(relFile, specifier)
        const domain = classifyProprietaryTarget(resolved)
        if (domain) {
          couplings.push({
            kind: 'core_imports_proprietary',
            file: relFile,
            target: resolved,
            domain,
          })
        }
      }
    }
  }

  couplings.sort((a, b) =>
    `${a.kind}|${a.file}|${a.target}`.localeCompare(`${b.kind}|${b.file}|${b.target}`),
  )

  const unique = []
  const seen = new Set()
  for (const item of couplings) {
    const key = `${item.kind}|${item.file}|${item.target}`
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(item)
    }
  }
  return unique
}

export function buildBaselineDocument(couplings) {
  const byDomain = Object.create(null)
  const byKind = Object.create(null)
  for (const c of couplings) {
    byDomain[c.domain] = (byDomain[c.domain] ?? 0) + 1
    byKind[c.kind] = (byKind[c.kind] ?? 0) + 1
  }
  return {
    schema: 'metasheet-open-core-boundary-ratchet/v1',
    policy: 'Community Core roots must never gain new edges into proprietary Enterprise/Industry modules. Count may only decrease.',
    coreRoots: [...COMMUNITY_CORE_ROOTS],
    summary: {
      totalLegacyCouplings: couplings.length,
      byKind,
      byDomain,
    },
    allowedLegacyCouplings: couplings,
  }
}

export function evaluateOpenCoreBoundaryRatchet({
  repoRoot = DEFAULT_REPO_ROOT,
  baselinePath = path.join(repoRoot, DEFAULT_BASELINE_REL_PATH),
  coreRoots = COMMUNITY_CORE_ROOTS,
} = {}) {
  if (!existsSync(baselinePath)) {
    throw new Error(`Missing Open-Core ratchet baseline file: ${baselinePath}`)
  }
  const baselineDoc = JSON.parse(readFileSync(baselinePath, 'utf8'))
  if (
    !baselineDoc
    || baselineDoc.schema !== 'metasheet-open-core-boundary-ratchet/v1'
    || !Array.isArray(baselineDoc.allowedLegacyCouplings)
  ) {
    throw new Error(`Malformed Open-Core ratchet baseline: ${baselinePath}`)
  }

  const keyOf = (entry) => `${entry.kind}|${entry.file}|${entry.target}`
  const baselineMap = new Map(baselineDoc.allowedLegacyCouplings.map((entry) => [keyOf(entry), entry]))
  const current = scanOpenCoreBoundaryCouplings(repoRoot, coreRoots)
  const currentMap = new Map(current.map((entry) => [keyOf(entry), entry]))

  const newViolations = current.filter((entry) => !baselineMap.has(keyOf(entry)))
  const retiredLegacyEntries = baselineDoc.allowedLegacyCouplings.filter((entry) => !currentMap.has(keyOf(entry)))

  return {
    ok: newViolations.length === 0,
    currentCount: current.length,
    baselineCount: baselineDoc.allowedLegacyCouplings.length,
    newViolations,
    retiredLegacyEntries,
  }
}

function main(argv) {
  const writeMode = argv.includes('--write-baseline')
  const baselinePath = path.join(DEFAULT_REPO_ROOT, DEFAULT_BASELINE_REL_PATH)

  if (writeMode) {
    const couplings = scanOpenCoreBoundaryCouplings(DEFAULT_REPO_ROOT)
    const doc = buildBaselineDocument(couplings)
    writeFileSync(baselinePath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    console.log(
      `[open-core-boundary-ratchet] Wrote baseline (${couplings.length} legacy couplings) to ${DEFAULT_BASELINE_REL_PATH}`,
    )
    return 0
  }

  const result = evaluateOpenCoreBoundaryRatchet({ repoRoot: DEFAULT_REPO_ROOT, baselinePath })
  if (!result.ok) {
    console.error(
      `[open-core-boundary-ratchet] FAIL: ${result.newViolations.length} NEW reverse coupling(s) from Community Core into proprietary modules detected:`,
    )
    for (const v of result.newViolations) {
      console.error(`  - [${v.kind}] ${v.file} -> ${v.target} (domain: ${v.domain})`)
    }
    console.error(
      ' Remediation: register commercial behavior via a Core SPI hook or UI slot from the proprietary module instead of importing proprietary code inside Community Core.',
    )
    return 1
  }

  console.log(
    `[open-core-boundary-ratchet] PASS: ${result.currentCount}/${result.baselineCount} legacy couplings (${result.retiredLegacyEntries.length} retired and ready to ratchet down).`,
  )
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (err) {
    console.error(`[open-core-boundary-ratchet] ERROR: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
