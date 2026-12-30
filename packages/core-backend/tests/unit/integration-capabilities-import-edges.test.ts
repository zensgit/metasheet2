/**
 * Who may load the capability modules, and which source files may name the capability tables.
 * Both are exact sets: a new importer, a re-export, a second load from an allowed file, or a new
 * file naming a table makes the test fail until the set is changed on purpose.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  NON_LITERAL_SPECIFIER,
  importEdgeViolations,
  importSpecifiers,
  listAllFiles,
  type ImportEdge,
} from '../helpers/import-edge-allowlist'

import { BACKGROUND_IMPORT_EDGES, BACKGROUND_MODULE, CAPABILITY_MODULE, collectCapabilityImportEdges } from '../helpers/capability-import-boundary'

const BACKEND = path.resolve(__dirname, '..', '..')
const ROOT = path.resolve(BACKEND, '..', '..')
const SRC = path.join(BACKEND, 'src')
const BACKEND_SCRIPTS = path.join(BACKEND, 'scripts')

const SRC_ALLOWLIST: ReadonlyArray<ImportEdge> = [
  ['integrations/integration-capability-evaluate.ts', './provider-capability-registry'],
  ['integrations/integration-capability-implementations.ts', './provider-capability-registry'],
  ['integrations/directory-integration-capabilities-service.ts', './integration-capability-evaluate'],
  ['integrations/directory-integration-capabilities-service.ts', './provider-capability-registry'],
  // The write service builds its answer with the read service's view builder, reads the table probe
  // and the row helpers of the display module, and takes its types from the registry. Its one
  // importer is the route.
  ['integrations/directory-integration-capabilities-write-service.ts', './directory-integration-capabilities-service'],
  ['integrations/directory-integration-capabilities-write-service.ts', './integration-capability-evaluate'],
  ['integrations/directory-integration-capabilities-write-service.ts', './provider-capability-registry'],
  ['routes/admin-directory-capabilities.ts', '../integrations/directory-integration-capabilities-write-service'],
  // The consumer resolver reads the switch, the production registry and implementation table, and the
  // pure evaluator and table probe of the display module. The authenticated notification sender is
  // its first consumer; its exact wiring edge is listed below.
  ['integrations/integration-capability-resolve-core.ts', './directory-integration-capabilities-flag'],
  ['integrations/integration-capability-resolve-core.ts', './integration-capability-evaluate'],
  ['integrations/integration-capability-resolve-core.ts', './integration-capability-implementations'],
  ['integrations/integration-capability-resolve.ts', './provider-capability-registry'],
  ['integrations/integration-capability-resolve.ts', './integration-capability-resolve-core'],
  ['integrations/integration-capability-resolve.ts', './integration-capability-witness'],
  ['integrations/integration-capability-resolve-background.ts', './integration-capability-resolve-core'],
  ['integrations/integration-capability-resolve-core.ts', './provider-capability-registry'],
  ['integrations/integration-capability-resolve-core.ts', './integration-capability-witness'],
  ['integrations/integration-capability-witness.ts', './provider-capability-registry'],
  ['routes/admin-directory-capabilities.ts', '../integrations/directory-integration-capabilities-flag'],
  ['routes/admin-directory-capabilities.ts', '../integrations/directory-integration-capabilities-service'],
  ['routes/admin-directory-capabilities.ts', '../integrations/integration-capability-implementations'],
  ['routes/admin-directory-capabilities.ts', '../integrations/provider-capability-registry'],
  ['index.ts', './routes/admin-directory-capabilities'],
  ['integrations/feishu/config.ts', '../provider-capability-registry'],
  ['routes/admin-directory-feishu.ts', '../integrations/directory-integration-capabilities-flag'],
  ['notifications/recipient-resolver.ts', '../integrations/provider-capability-registry'],
  ['notifications/endpoints-service.ts', '../integrations/integration-capability-evaluate'],
  ['notifications/endpoints-service.ts', '../integrations/directory-integration-capabilities-flag'],
  ['notifications/endpoints-service.ts', '../integrations/integration-capability-implementations'],
  ['notifications/endpoints-service.ts', '../integrations/provider-capability-registry'],
  ['notifications/verification-evidence.ts', '../integrations/provider-capability-registry'],
  ['notifications/verification-service.ts', '../integrations/provider-capability-registry'],
  ['notifications/notification-precondition.ts', '../integrations/provider-capability-registry'],
  ['routes/me-notification-wiring.ts', '../integrations/integration-capability-resolve'],
  ['routes/me-notification-wiring.ts', '../integrations/provider-capability-registry'],
  ['services/approval-personal-policy.ts', '../integrations/directory-integration-capabilities-flag'],
  ['services/approval-personal-channels.ts', '../integrations/integration-capability-resolve-background'],
  // Ceremony derives one integration scope from the corp id and app key. No other registry name.
  ['auth/admin-grant-target-ceremony.ts', '../integrations/provider-capability-registry'],
]

const read = (file: string): string => readFileSync(file, 'utf8')

function filesBelow(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir).flatMap((entry) => {
        if (entry === 'node_modules') return []
        const full = path.join(dir, entry)
        return statSync(full).isDirectory() ? filesBelow(full) : [full]
      })
    : []
}

describe('importers of the capability modules', () => {
  it('are exactly the allowlist under src', () => {
    const found = collectCapabilityImportEdges(SRC)
    expect(importEdgeViolations(found, SRC_ALLOWLIST)).toEqual([])
  })

  it('include no importer in the backend scripts', () => {
    const found = collectCapabilityImportEdges(BACKEND_SCRIPTS)
    expect(found).toEqual([])
  })

  it('exclude the legacy entry points, the sync paths and the credential and verification code', () => {
    const legacy = [
      'auth/dingtalk-oauth.ts',
      'routes/auth.ts',
      'auth/user-activate.ts',
      'integrations/dingtalk/work-notification-settings.ts',
      'integrations/dingtalk/work-notification-verify.ts',
      'directory/directory-sync.ts',
      'directory/directory-sync-scheduler.ts',
    ]
    for (const file of legacy) {
      const full = path.join(SRC, file)
      expect(existsSync(full), `${file} exists`).toBe(true)
      const specifiers = importSpecifiers(read(full), full)
      expect(specifiers.filter((specifier) => CAPABILITY_MODULE.test(specifier) || specifier === NON_LITERAL_SPECIFIER), file).toEqual([])
    }
  })

  it('are recognised in every spelling of a module load', () => {
    const spellings = [
      "import { x } from '../integrations/integration-capability-evaluate'",
      "import { x } from '../integrations/integration-capability-evaluate.js'",
      "export * from '../integrations/provider-capability-registry'",
      "const m = require('../integrations/integration-capability-implementations.js')",
      'const m = await import(`../integrations/directory-integration-capabilities-service`)',
      "type T = import('../integrations/directory-integration-capabilities-flag').X",
    ]
    for (const spelling of spellings) {
      const specifiers = importSpecifiers(spelling)
      expect(specifiers.some((specifier) => CAPABILITY_MODULE.test(specifier)), spelling).toBe(true)
    }
    expect(importSpecifiers('const m = require(name)')).toEqual([NON_LITERAL_SPECIFIER])
  })

  it('give the consumer resolver only the authenticated notification wiring importer, and recognise its loads', () => {
    expect(SRC_ALLOWLIST.filter(([, specifier]) => /(?:^|\/)integration-capability-resolve(?:\.[cm]?[jt]s)?$/.test(specifier))).toEqual([
      ['routes/me-notification-wiring.ts', '../integrations/integration-capability-resolve'],
    ])
    for (const spelling of [
      "import { x } from '../integrations/integration-capability-resolve'",
      "const m = require('../integrations/integration-capability-resolve.js')",
      "type T = import('./integration-capability-resolve').X",
    ]) {
      expect(importSpecifiers(spelling).some((specifier) => CAPABILITY_MODULE.test(specifier)), spelling).toBe(true)
    }
  })

  it('registers the same existing background imports as the notification boundary', () => {
    expect(SRC_ALLOWLIST.filter(([, specifier]) => BACKGROUND_MODULE.test(specifier))).toEqual(BACKGROUND_IMPORT_EDGES)
  })

  it('runs every new spelling through the real collector in a temporary source mirror', () => {
    const mirror = mkdtempSync(path.join(tmpdir(), 'capability-imports-'))
    const modules = ['integration-capability-resolve-background', 'integration-capability-resolve-core', 'integration-capability-witness']
    const spellings = (name: string): string[] => [
      `import { value } from '../integrations/${name}'`,
      `export { value } from '../integrations/${name}.js'`,
      `export * from '../integrations/${name}.ts'`,
      `const value = require('../integrations/${name}.cjs')`,
      `const value = import('../integrations/${name}.mjs')`,
      'const value = import(`../integrations/' + name + '`)',
      `import type { Value } from '../integrations/${name}'`,
      `import { type Value } from '../integrations/${name}'`,
      `type Value = import('../integrations/${name}').Value`,
    ]
    try {
      mkdirSync(path.join(mirror, 'routes'))
      mkdirSync(path.join(mirror, 'integrations'))
      for (const name of modules) for (const source of spellings(name)) {
        writeFileSync(path.join(mirror, 'routes/request.ts'), source)
        const found = collectCapabilityImportEdges(mirror)
        expect(found, source).toHaveLength(1)
        expect(importEdgeViolations(found, []), source).toHaveLength(1)
      }
      rmSync(path.join(mirror, 'routes/request.ts'))
      writeFileSync(path.join(mirror, 'integrations/integration-capability-resolve.ts'), "export { shape } from './integration-capability-witness'")
      expect(importEdgeViolations(collectCapabilityImportEdges(mirror), [
        ['integrations/integration-capability-resolve.ts', './integration-capability-witness'],
      ])).toEqual([])
    } finally { rmSync(mirror, { recursive: true, force: true }) }
  })

  it('treat a second load of the same module from an allowed file as a violation', () => {
    const doubled: ImportEdge[] = [...SRC_ALLOWLIST, ['routes/admin-directory-capabilities.ts', '../integrations/provider-capability-registry']]
    expect(importEdgeViolations(doubled, SRC_ALLOWLIST)).toEqual([
      'unexpected: routes/admin-directory-capabilities.ts -> ../integrations/provider-capability-registry',
    ])
  })
})

describe('source files that name a capability table', () => {
  const TABLE_NAME = /directory_integration_capabilit(?:ies|y_history)/
  const ROOTS = [SRC, path.join(ROOT, 'scripts'), BACKEND_SCRIPTS, path.join(ROOT, '.github'), path.join(ROOT, 'docker')]
  // Exact namers. A new file, including another migration or reader, is a violation until added here.
  const ALLOWED = [
    'packages/core-backend/src/auth/admin-grant-receiving-reader.ts',
    'packages/core-backend/src/auth/admin-grant-target-ceremony.ts',
    'packages/core-backend/src/auth/strict-dingtalk-entry.ts',
    'packages/core-backend/src/db/migrate.ts',
    // MO-A2a: the frozen organization-id column list the registry backfill reads (bound_org_id only, read-only).
    'packages/core-backend/src/db/migrations/_org-registry-columns.ts',
    'packages/core-backend/src/db/migrations/zzzz20261106130000_create_directory_integration_capabilities.ts',
    'packages/core-backend/src/db/migrations/zzzz20261117183000_admin_grant_receiving_invalidation.ts',
    // MO-A1b discard: lists the history table's integration_id as a reference that may dangle. It builds no SQL on it.
    'packages/core-backend/src/directory/org-directory-sources.ts',
    'packages/core-backend/src/integrations/directory-integration-capabilities-write-service.ts',
    'packages/core-backend/src/integrations/integration-capability-evaluate.ts',
    'packages/core-backend/src/integrations/integration-capability-resolve-core.ts',
    // MO-H0: the hard-rule readiness scan counts cross-organization references of the two capability tables
    // (bound_org_id, integration_id); read-only, org-hard-rule-spec.guard.test.ts refuses a write statement there.
    'packages/core-backend/src/org/hard-rule-spec-generated.ts',
    // R90 kit test fixture: a frozen list of migration file names. It runs no SQL.
    'scripts/ops/r90/fixtures/migration-names.txt',
  ]

  it('are exactly the audited readers, the one writer, the two migrations, the runner help text, and the R90 name list', () => {
    const named: string[] = []
    for (const root of ROOTS) {
      expect(existsSync(root), root).toBe(true)
      for (const file of filesBelow(root)) {
        if (TABLE_NAME.test(readFileSync(file, 'utf8'))) named.push(path.relative(ROOT, file))
      }
    }
    expect(named.sort()).toEqual(ALLOWED)
  })

  it('scans a non-trivial population', () => {
    const count = ROOTS.reduce((total, root) => total + filesBelow(root).length, 0)
    expect(count).toBeGreaterThan(500)
    expect(listAllFiles(SRC).length).toBeGreaterThan(300)
  })
})
