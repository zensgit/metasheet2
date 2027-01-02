#!/usr/bin/env node
/**
 * Dependency-matrix test for the Global History flag manifest (R12-C).
 *
 * This MUST fail if someone deletes a rule from the manifest: each `test(...)` below asserts a named
 * violation id fires for a specific illegal combination, so removing the corresponding `rules` entry
 * (or its dependsOn/conflictsWith wiring) drops the violation out of `evaluateFlagRules()`'s output and
 * the assertion goes from pass to fail — it does not silently pass either way.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  GLOBAL_HISTORY_CONTEXT_KEYS,
  GLOBAL_HISTORY_FLAG_BY_KEY,
  GLOBAL_HISTORY_FLAG_KEYS,
  GLOBAL_HISTORY_FLAG_MANIFEST,
  evaluateFlagRules,
  isActivated,
  isActivatedIn,
  isMisconfiguredTruthy,
  renderFlagValueForOperator,
} from './global-history-flag-manifest.mjs'

function violationIds(flags) {
  return evaluateFlagRules(flags).map((v) => v.id)
}

test('watch-challenge manifest provenance names the canonical exported flag', () => {
  const key = 'ELEARNING_WATCH_CHALLENGE_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec)
  assert.equal(
    spec.source,
    'packages/core-backend/src/elearning/feature-flags.ts#ELEARNING_WATCH_CHALLENGE_ENABLED',
  )
})

test('onboarding requires the assignment and exam flags and explicit opt-in', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.ELEARNING_ONBOARDING_ENABLED
  assert.equal(spec.source, 'packages/core-backend/src/elearning/onboarding-flag.ts#isElearningOnboardingEnabled')
  assert.equal(spec.activationValue, 'true')
  assert.deepEqual(spec.dependsOn, [
    'ELEARNING_ENABLED',
    'ELEARNING_CONTENT_ENABLED',
    'ELEARNING_ASSIGNMENT_ENABLED',
    'ELEARNING_ASSESSMENT_ENABLED',
    'ELEARNING_MEDIA_ENABLED',
  ])
})

test('online-enrollment manifest provenance names the canonical exported flag', () => {
  const key = 'ELEARNING_ENROLLMENT_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec)
  assert.equal(
    spec.source,
    'packages/core-backend/src/elearning/feature-flags.ts#ELEARNING_ENROLLMENT_ENABLED',
  )
  assert.deepEqual(spec.dependsOn, [
    'ELEARNING_ENABLED',
    'ELEARNING_CONTENT_ENABLED',
  ])
})

test('approval CC unread badge switch (test report 2026-10-08): boolean, exact true, sourced from its exported predicate', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.APPROVAL_CC_UNREAD_BADGE_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.deepEqual(spec.dependsOn, [])
  assert.equal(
    spec.source,
    'packages/core-backend/src/services/approval-notify-badge-flags.ts#isApprovalCcUnreadBadgeEnabled',
  )
  assert.equal(isActivated(spec, 'true'), true)
  assert.equal(isActivated(spec, 'TRUE'), false)
  assert.equal(isActivated(spec, ' true'), false)
})

test('approval new-outcome badge switch (test report 2026-10-08): boolean, exact true, sourced from its exported predicate', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.APPROVAL_MINE_OUTCOME_BADGE_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.deepEqual(spec.dependsOn, [])
  assert.equal(
    spec.source,
    'packages/core-backend/src/services/approval-notify-badge-flags.ts#isApprovalMineOutcomeBadgeEnabled',
  )
  assert.equal(isActivated(spec, 'true'), true)
  assert.equal(isActivated(spec, 'True'), false)
})

// 备料存档 switch (table-action MVP persist): gates the one route that writes the MVP snapshot tables, and predates the
// manifest. Its existing route normalizes the input. The selected workflow requires an exact dependency.
test('MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED manifest entry: case-insensitive true for the MVP route', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, true)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'plugins/plugin-integration-core/lib/http-routes.cjs#stockPreparationTableActionMvpPersistEnabled')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const reader = readFileSync(path.join(root, 'plugins/plugin-integration-core/lib/http-routes.cjs'), 'utf8')
  assert.ok(reader.includes('function stockPreparationTableActionMvpPersistEnabled() {'))
  assert.ok(reader.includes("return String(process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED ?? '').trim().toLowerCase() === 'true'"))
  // The single gated route, and the purpose text names it.
  assert.ok(reader.includes("['POST', '/api/integration/table-actions/:actionId/mvp-persist', 'tableActionMvpPersist'],"))
  assert.ok(spec.purpose.includes('POST /api/integration/table-actions/:actionId/mvp-persist'))
  for (const value of ['true', 'TRUE', ' true ', 'True']) assert.equal(isActivated(spec, value), true, value)
  for (const value of ['1', 'yes', 'on', '', undefined]) assert.equal(isActivated(spec, value), false, String(value))
})

const selectedSandboxSource = 'packages/core-backend/src/plugin-runtime-config.ts'
function stockPrepSandboxFlagsInSource() {
  const source = readFileSync(path.join(REPO_ROOT, selectedSandboxSource), 'utf8')
  return [...new Set([...source.matchAll(/\benv\.(STOCK_PREP_SANDBOX_[A-Z0-9_]+)/g)].map(match => match[1]))].sort()
}

test('selected dispatch sandbox reads registered exact switches and a redacted deployment allowlist', () => {
  const mode = 'STOCK_PREP_SANDBOX_MODE'
  const capture = 'STOCK_PREP_SANDBOX_CAPTURE_SELECTED_DISPATCH_PREVIEWS_ENABLED'
  const reductions = 'STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED'
  const targets = 'STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS'
  const persist = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  assert.deepEqual(stockPrepSandboxFlagsInSource(), [mode, capture, reductions, targets].sort())
  for (const key of [mode, capture, reductions]) {
    const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
    assert.equal(spec.danger, 'high')
    assert.equal(spec.type, 'boolean')
    assert.equal(isActivated(spec, 'true'), true)
    for (const value of [undefined, '', 'false', 'TRUE', ' true', 'true ', '1', 'on']) {
      assert.equal(isActivated(spec, value), false)
    }
  }
  const list = GLOBAL_HISTORY_FLAG_BY_KEY[targets]
  assert.equal(list.type, 'list')
  assert.equal(renderFlagValueForOperator(list, 'synthetic_first, synthetic_second'), 'set(count=2)')
  for (const key of [capture, reductions, targets]) {
    assert.equal(GLOBAL_HISTORY_FLAG_BY_KEY[key].source, `${selectedSandboxSource}#resolveSelectedDispatchSandbox`)
  }
  const valid = { [mode]: 'true', [persist]: 'true', [capture]: 'true', [reductions]: 'true', [targets]: 'plm_stock_preparation_sandbox' }
  assert.deepEqual(violationIds(valid), [])
  for (const value of [undefined, 'false', ' TRUE ']) {
    for (const key of [mode, persist]) {
      assert.deepEqual(violationIds({ ...valid, [key]: value }), ['selected-dispatch-without-exact-sandbox-persist'])
    }
    assert.deepEqual(violationIds({ ...valid, [capture]: value }), ['selected-reductions-without-dispatch-capture'])
    assert.deepEqual(violationIds({ ...valid, [reductions]: value }), [])
  }
})

// YiDa owner-run 测试连接 (ADR adr-yida-connection-test-20261028, R-64): its own default-OFF switch,
// danger high like the send switch, exact literal only, independent of the send switch, every cited file real.
test('INTEGRATION_YIDA_CONNECTION_TEST_ENABLED manifest entry: exact true, danger high, independent, sources exist', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_CONNECTION_TEST_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.ok(spec.purpose.includes('Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED'))
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ').map((entry) => entry.split('#')[0])) {
    assert.ok(readFileSync(path.join(root, cited), 'utf8').length > 0, cited)
  }
  const host = readFileSync(path.join(root, 'packages/core-backend/src/index.ts'), 'utf8')
  assert.ok(host.includes('readEnablement: () => process.env.INTEGRATION_YIDA_CONNECTION_TEST_ENABLED,'))
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false)
})

// YiDa saved connections (issue #7066): its own default-OFF switch, danger high, exact literal only, independent of
// the send switch, every cited file real, the migration on disk exactly once.
test('INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED manifest entry: exact true, danger high, independent, sources exist', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.ok(spec.purpose.includes('Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED'))
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ').map((entry) => entry.split('#')[0])) {
    assert.ok(readFileSync(path.join(root, cited), 'utf8').length > 0, cited)
  }
  const host = readFileSync(path.join(root, 'packages/core-backend/src/index.ts'), 'utf8')
  assert.ok(host.includes('readEnablement: () => process.env.INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED,'))
  assert.equal(readdirSync(path.join(root, 'packages/core-backend/src/db/migrations'))
    .filter((name) => name.startsWith('zzzz20261204100000_create_integration_yida_saved_connections')).length, 1)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false)
})

test('YiDa owner role requires exact true and is independent of the installer and send switches', async () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_OWNER_ROLE_ENABLED
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false)
  const { YIDA_PUSH_FLAGS } = await import('./metasheet-r88-test-package.mjs')
  assert.ok(!YIDA_PUSH_FLAGS.includes(spec.key))
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ')) assert.ok(existsSync(path.join(root, cited)), cited)
})

test('INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED is independent, high danger and requires exact true', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.ok(spec.purpose.includes('Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED'))
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ').map((entry) => entry.split('#')[0])) {
    assert.ok(readFileSync(path.join(root, cited), 'utf8').length > 0, cited)
  }
  const host = readFileSync(path.join(root, 'packages/core-backend/src/index.ts'), 'utf8')
  assert.ok(host.includes('process.env.INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED'))
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false)
})

// YiDa setup drafts (issue #7066, refresh and continue): its own default-OFF switch, danger high, exact literal only,
// independent of the send switch, every cited file real, the migration on disk exactly once.
test('INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED manifest entry: exact true, danger high, independent, sources exist', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.ok(spec.purpose.includes('Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED'))
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ').map((entry) => entry.split('#')[0])) {
    assert.ok(readFileSync(path.join(root, cited), 'utf8').length > 0, cited)
  }
  const host = readFileSync(path.join(root, 'packages/core-backend/src/index.ts'), 'utf8')
  assert.ok(host.includes('readEnablement: () => process.env.INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED,'))
  assert.equal(readdirSync(path.join(root, 'packages/core-backend/src/db/migrations'))
    .filter((name) => name.startsWith('zzzz20261204180000_create_integration_yida_setup_drafts')).length, 1)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false)
})

// YiDa 测试连接 form-definition read (ADR adr-yida-connection-test-20261028, addendum 2026-11-23): its own
// default-OFF switch, danger high, exact literal only, independent of the send switch, every cited file real.
test('INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED manifest entry: exact true, danger high, independent, sources exist', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.ok(spec.purpose.includes('Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED'))
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ').map((entry) => entry.split('#')[0])) {
    assert.ok(readFileSync(path.join(root, cited), 'utf8').length > 0, cited)
  }
  const host = readFileSync(path.join(root, 'packages/core-backend/src/index.ts'), 'utf8')
  assert.ok(host.includes('readFormFieldsEnablement: () => process.env.INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED,'))
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false)
})

// YiDa 发料确认日期回写 (slice Y9a): the switch is danger high, exact literal only, read by the plugin module through
// the exported predicate; the target list is a list (never a dependsOn). Both are read in the plugin lib, so the
// completeness scan below covers the INTEGRATION_YIDA_ISSUE_CONFIRM_ family there (a phantom otherwise).
test('INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED + _TARGET_REFS: exact true, danger high, plugin predicate and list parser', async () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'plugins/plugin-integration-core/lib/yida-issue-confirm-writeback.cjs#issueConfirmWritebackEnabled')
  assert.match(spec.purpose, /O-level/)
  // D14: the write-back also reads the project-sheets switch, and off is a counted skip (never a trace).
  assert.match(spec.purpose, /MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED[^;]*project_sheets_disabled[^;]*no trace row/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', 'True', ' true', 'true ', '1', 'yes', 'on', '', undefined]) {
    assert.equal(isActivated(spec, value), false, JSON.stringify(value))
  }
  // The manifest semantics are the reader semantics: the exported predicate gives the same answer on the same matrix.
  const { createRequire } = await import('node:module')
  const plugin = createRequire(import.meta.url)('../../plugins/plugin-integration-core/lib/yida-issue-confirm-writeback.cjs')
  for (const value of ['true', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on', '', undefined]) {
    assert.equal(plugin.issueConfirmWritebackEnabled({ INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED: value }), isActivated(spec, value), JSON.stringify(value))
  }
  const source = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/yida-issue-confirm-writeback.cjs'), 'utf8')
  assert.ok(source.includes("ISSUE_CONFIRM_WRITEBACK_ENABLED_ENV = 'INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED'"))
  assert.ok(source.includes("env[ISSUE_CONFIRM_WRITEBACK_ENABLED_ENV] === 'true'"))
  const list = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS
  assert.ok(list)
  assert.equal(list.type, 'list')
  assert.equal(list.danger, 'high')
  assert.deepEqual(list.dependsOn, [])
  assert.equal(list.source, 'plugins/plugin-integration-core/lib/yida-issue-confirm-writeback.cjs#parseIssueConfirmTargetRefs')
  assert.equal(isActivated(list, 'true'), false)
  assert.ok(source.includes("ISSUE_CONFIRM_TARGET_REFS_ENV = 'INTEGRATION_YIDA_ISSUE_CONFIRM_TARGET_REFS'"))
})

// ASSUMPTION(task-m4): [own-28] the TASKS_ENABLED entry: danger medium, both read points, and the
// M4 migration the task routes depend on (named as it is on disk, so a rename is followed here).
test('TASKS_ENABLED manifest entry: danger medium, both read points, and the M4 migration on disk', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.TASKS_ENABLED
  assert.ok(spec)
  assert.equal(spec.danger, 'medium')
  assert.equal(
    spec.source,
    'packages/core-backend/src/routes/tasks.ts#tasksRouter; packages/core-backend/src/tasks/feature-flag.ts#isTasksEnabled',
  )
  const migrationsDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'packages/core-backend/src/db/migrations')
  const m4 = readdirSync(migrationsDir).filter((name) => /^zzzz\d{14}_create_task_m4_tables\.ts$/.test(name))
  assert.equal(m4.length, 1)
  assert.ok(spec.purpose.includes(m4[0].replace(/\.ts$/, '')), 'purpose names the M4 migration')
  assert.ok(spec.purpose.includes('task_list_items, task_list_members and task_user_settings'), 'purpose names the M4 tables the routes read')
  for (const prefix of ['/api/tasks ', '/api/task-settings', '/api/task-lists', '/api/task-groups']) {
    assert.ok(spec.purpose.includes(prefix), `purpose names the ${prefix.trim()} prefix`)
  }
})

// NON-TAUTOLOGICAL completeness: derive the flag set from SOURCE (grep packages/core-backend/src), NOT from
// a hand-copied list. A flag READ in source but MISSING from the manifest fails here — this is exactly how
// the 19th flag (MULTITABLE_SHEET_REVERT_MAX_RECORDS) slipped through the earlier hardcoded-list test, which
// asserted the manifest against a copy of itself and stayed green while missing it (owner REQUEST-CHANGES).
// The denylist below is the ONLY reviewed part: it names the NON-Global-History flag families. A NEW flag
// added to source that matches neither the manifest nor the denylist FAILS this test and forces a human to
// categorize it (→ manifest if it's a recovery/history flag, → denylist with a reason if it's out of scope).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function hasVerifiedViteFlagSource(spec) {
  if (!/^VITE_[A-Z0-9_]+$/.test(spec.key)) return false
  const match = /^apps\/web\/src\/[A-Za-z0-9_./-]+\.ts#([A-Za-z_$][\w$]*)$/.exec(spec.source)
  if (!match) return false

  const webSourceRoot = path.join(REPO_ROOT, 'apps/web/src')
  const sourcePath = path.resolve(REPO_ROOT, spec.source.split('#')[0])
  const relativeSourcePath = path.relative(webSourceRoot, sourcePath)
  if (
    relativeSourcePath === '..'
    || relativeSourcePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeSourcePath)
  ) return false
  let source
  try {
    source = readFileSync(sourcePath, 'utf8')
  } catch {
    return false
  }
  return source.includes(`export function ${match[1]}(`)
    && source.includes(`import.meta.env.${spec.key}`)
}

test('account language requires an explicit API opt-in and a separately opted-in web build', () => {
  const api = GLOBAL_HISTORY_FLAG_BY_KEY.ACCOUNT_LOCALE_ENABLED
  const web = GLOBAL_HISTORY_FLAG_BY_KEY.VITE_ACCOUNT_LOCALE_ENABLED
  assert.deepEqual(web.dependsOn, [api.key])
  assert.ok(readRepoSource(api.source.split('#')[0]).includes("process.env.ACCOUNT_LOCALE_ENABLED === 'true'"))
  assert.ok(hasVerifiedViteFlagSource(web))
  for (const spec of [api, web]) {
    assert.equal(isActivated(spec, 'true'), true)
    for (const value of [undefined, '', 'false', 'TRUE', ' true', 'true ', '1']) assert.equal(isActivated(spec, value), false)
  }
})

test('VITE manifest entries require an exact frontend source binding', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.VITE_MULTITABLE_RANGE_FILL_ENABLED
  assert.ok(spec)
  assert.equal(hasVerifiedViteFlagSource(spec), true)
  assert.equal(
    hasVerifiedViteFlagSource({ ...spec, key: 'VITE_UNREGISTERED_EXAMPLE' }),
    false,
  )
  assert.equal(
    hasVerifiedViteFlagSource({ ...spec, source: 'packages/core-backend/src/example.ts#isEnabled' }),
    false,
  )
  assert.equal(
    hasVerifiedViteFlagSource({
      ...spec,
      source: 'apps/web/src/../../packages/core-backend/src/example.ts#isEnabled',
    }),
    false,
  )
})

// Non-boolean e-learning env reads that belong in the manifest, by exact name. A suffix rule such
// as *_MS would also catch source constants (ELEARNING_MEDIA_FFPROBE_TIMEOUT_MS and friends are
// not env reads). #6175: the audience catalog scan timeout.
const ELEARNING_NON_BOOLEAN_FLAGS = new Set(['ELEARNING_AUDIENCE_SCAN_TIMEOUT_MS'])

// Non-boolean task-line env reads that belong in the manifest, by exact name (same reason as
// above: a suffix rule would also catch source constants). M4 PR-3b: the scheduler tick interval.
const TASKS_NON_BOOLEAN_FLAGS = new Set(['TASKS_SCHEDULER_INTERVAL_MS'])

// Non-boolean YiDa env reads that belong in the manifest, by exact name (same reason as above: the
// `_ENABLED` rule keeps constant names and refusal codes out). Design baseline v2.3 D20: the exact
// list of test-copy target refs that may still take unbound rows, read in index.ts as process.env.
const YIDA_NON_BOOLEAN_FLAGS = new Set(['INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS'])

test('audience scan timeout (#6175): numeric, default 5000, sourced from the resolver parser', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.ELEARNING_AUDIENCE_SCAN_TIMEOUT_MS
  assert.ok(spec)
  assert.equal(spec.type, 'numeric')
  assert.equal(
    spec.source,
    'packages/core-backend/src/services/elearning-audience-resolver.ts#resolveElearningAudienceScanTimeoutMs',
  )
  assert.match(spec.activationValue, /default 5000/)
  assert.match(spec.activationValue, /0 = no scan timeout/)
  assert.deepEqual(spec.dependsOn, ['ELEARNING_ENABLED'])
  assert.equal(isActivated(spec, '5000'), false)
  assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  const resolver = readFileSync(
    path.join(REPO_ROOT, 'packages/core-backend/src/services/elearning-audience-resolver.ts'),
    'utf8',
  )
  assert.match(resolver, /export function resolveElearningAudienceScanTimeoutMs\(/)
  assert.match(resolver, /ELEARNING_AUDIENCE_SCAN_TIMEOUT_ENV = 'ELEARNING_AUDIENCE_SCAN_TIMEOUT_MS'/)
  assert.match(resolver, /ELEARNING_AUDIENCE_SCAN_TIMEOUT_DEFAULT_MS = 5_000/)
})

// M4 PR-3b: the three pipeline switches name the M4 migration they depend on as it is on disk, and
// no other M4 migration name, so a rename of that migration is followed in their purposes too.
test('task notification pipeline switches (M4 PR-3b): each purpose names the M4 migration on disk', () => {
  const migrationsDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'packages/core-backend/src/db/migrations')
  const m4 = readdirSync(migrationsDir).filter((name) => /^zzzz\d{14}_create_task_m4_tables\.ts$/.test(name))
  assert.equal(m4.length, 1)
  const onDisk = m4[0].replace(/\.ts$/, '')
  for (const key of [
    'TASKS_SCHEDULER_ENABLED',
    'TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED',
    'TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED',
  ]) {
    const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
    assert.ok(spec, key)
    const named = [...spec.purpose.matchAll(/zzzz\d{14}_create_task_m4_tables/g)].map((match) => match[0])
    assert.deepEqual(named, [onDisk], `${key} purpose names the M4 migration on disk`)
  }
})

// M4 PR-3b S5: TASKS_ENABLED is also the prerequisite of the scheduler and the delivery worker
// (ASSUMPTION(task-m4): [own-3b-06]); its purpose names both switches it gates.
test('TASKS_ENABLED purpose (M4 PR-3b): names the scheduler and the delivery worker switches it gates', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.TASKS_ENABLED
  assert.ok(spec)
  for (const key of ['TASKS_SCHEDULER_ENABLED', 'TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED']) {
    assert.ok(GLOBAL_HISTORY_FLAG_BY_KEY[key], key)
    assert.ok(spec.purpose.includes(key), `TASKS_ENABLED purpose names ${key}`)
  }
  assert.match(spec.purpose, /prerequisite of the task scheduler and its notification delivery worker/)
})

test('task scheduler interval (M4 PR-3b): numeric, default 60000, clamped to half the scan window, sourced from the flags parser', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.TASKS_SCHEDULER_INTERVAL_MS
  assert.ok(spec)
  assert.equal(spec.type, 'numeric')
  assert.equal(spec.source, 'packages/core-backend/src/services/task-notification-flags.ts#resolveTaskSchedulerIntervalMs')
  assert.match(spec.activationValue, /default 60000/)
  assert.match(spec.activationValue, /\[5000, 3600000\]/)
  assert.match(spec.purpose, /\[5000, 3600000\]/)
  assert.deepEqual(spec.dependsOn, ['TASKS_SCHEDULER_ENABLED'])
  assert.equal(spec.rules, undefined)
  assert.equal(isActivated(spec, '60000'), false)
  assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  const flags = readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/services/task-notification-flags.ts'), 'utf8')
  assert.match(flags, /export function resolveTaskSchedulerIntervalMs\(/)
  assert.match(flags, /env\.TASKS_SCHEDULER_INTERVAL_MS/)
  assert.match(flags, /TASK_SCHEDULER_INTERVAL_DEFAULT_MS = 60_000/)
  assert.match(flags, /TASK_SCHEDULER_INTERVAL_MIN_MS = 5_000/)
  assert.match(flags, /TASK_SCHEDULER_INTERVAL_MAX_MS = TASK_REMINDER_SCAN_WINDOW_MS \/ 2/)
})

// MAINTAINER NOTE: these are PREFIX families — a future flag that shares one of these prefixes is
// auto-denied (treated as out of scope) WITHOUT failing this test. That is correct today (no recovery/
// history flag lives under AI_/ATTACHMENT_/EMAIL_), but if a Global-History flag is ever named with one
// of these prefixes it would be silently excluded here. If that happens, switch that family to NON_GH_EXACT.
const NON_GH_PREFIXES = [
  'MULTITABLE_AI_', // AI fields / bulk-fill / ledger / tenant caps
  'MULTITABLE_ATTACHMENT_', // attachment storage / cleanup / blob retention
  'MULTITABLE_EMAIL_', // email transport / SMTP / smoke
]
const NON_GH_EXACT = new Set([
  // B3 (#5702): three multitable ERROR CODES (ensureSystemBase's adoption / input refusals and
  // plugin-scope's base-prefix refusal) — not flags, nobody reads them from process.env — but the
  // `MULTITABLE_[A-Z_0-9]+` grep below catches them like any other token, so they are excluded here.
  'MULTITABLE_BASE_ADOPTION_REFUSED',
  'MULTITABLE_BASE_SCOPE_FORBIDDEN',
  'MULTITABLE_SYSTEM_BASE_INPUT_INVALID',
  // 批次标识 BI-5: the input refusal code of the view landing primitives (multitable/view-landing.ts) — an error
  // code, not a flag; nobody reads it from process.env.
  'MULTITABLE_VIEW_LANDING_INPUT_INVALID',
  'MULTITABLE_AGGREGATE_MAX_ROWS', // read-aggregation row cap
  // 自定义模板表名常量(#5617)，不是环境开关：它是 migration 与 custom-template-store 共用的表名字面量，
  // 被这条 `MULTITABLE_[A-Z_0-9]+` grep 当成 flag 抓到。列在这里等于声明「不得要求它出现在
  // GLOBAL_HISTORY_FLAG_MANIFEST 里」，而不是把它注册成 flag。
  'MULTITABLE_CUSTOM_TEMPLATES_TABLE',
  // 「使用模板」去重账本的表名常量(#5861)，不是环境开关：它是
  // db/migrations/zzzz20260919140000_create_multitable_template_install_ledger.ts 导出的表名字面量，
  // 没有任何一处从 process.env 读它（那条去重路径一个 env 开关都没有：窗口、锁等待上限、清理条数
  // 都是源码常量，见 multitable/template-install-dedupe.ts 的 TEMPLATE_INSTALL_* 导出）。
  // 与上面的 MULTITABLE_CUSTOM_TEMPLATES_TABLE 同形，被这条 `MULTITABLE_[A-Z_0-9]+` grep 抓到。
  // 列在这里等于声明「不得要求它出现在 GLOBAL_HISTORY_FLAG_MANIFEST 里」，而不是把它注册成 flag。
  'MULTITABLE_TEMPLATE_INSTALL_LEDGER_TABLE',
  'MULTITABLE_CAPABILITY_KEYS', // capability registry
  'MULTITABLE_ENABLE_CROSSBASE_MIRROR_WRITE', // cross-base mirror write (separate line)
  'MULTITABLE_ENSURE_FIELDS_OVERWRITE_MODE', // P0-S S3: provisioning destructive-reconcile guard mode (refuse[default]|overwrite|observe|preserve) — not a Global-History/recovery flag
  'MULTITABLE_ENSURE_FIELDS_REFUSED', // P0-S S3 destructive-reconcile refusal error code, not a flag
  'MULTITABLE_PLUGIN_SHEET_SCOPE_MODE', // P0-S S4: plugin sheet-scope enforcement mode (observe|enforce) — not a Global-History/recovery flag
  'MULTITABLE_ENABLE_PERSONAL_VIEWS', // personal views (separate line)
  'MULTITABLE_ENABLE_REQUEST_METADATA_CACHE', // W8-4: per-request multitable metadata memo (perf, default off, 120s hard deadline) — not a Global-History/recovery flag
  'MULTITABLE_OUTBOUND_WEBHOOKS_DISABLED', // ops switch that pauses subscription webhook sends (default off) — not a Global-History/recovery flag
  // W9: kill-switch for the stock-prep per-chunk batch idempotency-key lookup (perf, default ON; set
  // to `false`/`0`/`off`/`no` to fall back to the per-row lookup). Not a Global-History/recovery
  // flag, which is what this list means: NON_GH_EXACT is the EXCLUSION list for the grep below, so
  // an entry here is a statement that the name must NOT be demanded in GLOBAL_HISTORY_FLAG_MANIFEST
  // — it is not itself a registration. It is listed pre-emptively: the read lives in the PLUGIN
  // (plugins/plugin-integration-core/lib/stock-preparation-apply-writer.cjs) and this grep only
  // covers packages/core-backend/src, so today the entry is inert. It earns its place the day the
  // read moves into core-backend, when it keeps the completeness check from demanding a
  // Global-History entry this flag does not belong in.
  'MULTITABLE_STOCK_PREP_BATCH_KEY_LOOKUP',
  // Existing switch of plugin-integration-core (automatic PLM archive), older than this registry. The sign-in
  // middleware reads it only to name the archive route in its log line; it is not a Global-History flag.
  'MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED',
  'MULTITABLE_FIELD_INPUT_TYPES', // field-input-type registry
  'MULTITABLE_FIELD_TYPES', // field-type registry
  'MULTITABLE_FIELDS', // e-learning projection field registry suffix, not a flag
  'MULTITABLE_FORMULA_BULK_RECOMPUTE_MAX_ROWS', // formula recompute cap
  'MULTITABLE_METRIC_FIELDS', // e-learning projection metric-field registry suffix, not a flag
  'MULTITABLE_OBJECT_SCOPE_FORBIDDEN', // scope guards
  'MULTITABLE_PROJECT_NAMESPACE_FORBIDDEN',
  // 记录级送审(#5754)的四个常量名，都不是环境开关，没有任何一处从 process.env 读它们；列在这里
  // 等于声明「不得要求它出现在 GLOBAL_HISTORY_FLAG_MANIFEST 里」，而不是把它注册成 flag。
  // 用 EXACT 而不是前缀家族：前缀会把未来同名下的真开关也静默放行（见上方 MAINTAINER NOTE）。
  'MULTITABLE_RECORD_APPROVAL_IN_FLIGHT_STATUSES', // 送审在途状态字面量 ['creating','pending']（迁移的部分唯一索引与 service 共用），不是 flag
  'MULTITABLE_RECORD_APPROVAL_SUBMISSIONS_TABLE', // 送审记录表名字面量（迁移与 service 共用），不是 flag
  'MULTITABLE_SUBMIT_APPROVAL_PERMISSION', // permission code constant（multitable/submit-approval-permission.ts）
  'MULTITABLE_SUBMIT_APPROVAL_PERMISSION_CODE', // 同一权限码在迁移侧的常量名，不是 flag
  'MULTITABLE_SHARE_PERMISSIONS', // share permission registry
  'MULTITABLE_SHEETS_TABLE', // e-learning projection mapping-table name suffix, not a flag
  // Schema-management permission split: these four are CONSTANT NAMES (permission codes and the
  // env-var name itself), not flags. The one real flag, MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA,
  // is registered in the manifest instead.
  'MULTITABLE_LEGACY_MANAGE_SCHEMA_FLAG_ENV', // the env-var NAME constant, not the flag
  'MULTITABLE_MANAGE_SCHEMA_PERMISSION', // permission code constant
  'MULTITABLE_MANAGE_SCHEMA_PERMISSION_CODE', // permission code constant
  'MULTITABLE_WRITE_PERMISSION', // permission code constant
  'MULTITABLE_SHEET_SCOPE_FORBIDDEN',
  // 一个项目一张备料表 S3 (R-37): the plugin-scope wrapper's typed 403 when a plugin asks `ensureObject` for a
  // `systemKind` stamp it may not have (multitable/stock-preparation-overview-contract.ts
  // `StockPreparationOverviewSystemKindError.code`). An ERROR CODE, not a flag: nothing reads it from
  // process.env, and the gate it names has no switch — the stamp is admitted for exactly one (plugin, kind,
  // object) triple, always. Listed here (not registered) for the same reason as the scope codes around it.
  'MULTITABLE_SYSTEM_KIND_FORBIDDEN',
  'MULTITABLE_UNIT_OF_WORK_SCOPE_FORBIDDEN', // plugin-scoped records UOW error code, not a flag
  'MULTITABLE_UNIT_OF_WORK_UNAVAILABLE', // required host-capability error code, not a flag
  // 客户反馈 2026-09-24 #4a (managed-table zh relabel, multitable/object-display-name-relabel.ts): four
  // ERROR CODES of the relabel primitive's typed refusals. Nobody reads them from process.env. The one
  // real flag of that module, MULTITABLE_MANAGED_TABLE_RELABEL_ENABLED, is registered in the manifest.
  'MULTITABLE_RELABEL_INPUT_INVALID', // malformed relabel request (400), not a flag
  'MULTITABLE_RELABEL_SCOPE_FORBIDDEN', // object not bound to the caller's project in the registry (403), not a flag
  'MULTITABLE_RELABEL_APPLY_DISABLED', // write leg refused because the operator switch is off (409), not a flag
  'MULTITABLE_RELABEL_PLAN_CHANGED', // write leg refused because the plan differs from the preview (409), not a flag
  // 备料分批拉取第一期 step 3 (PR #6507, register R-53): the sheet-level grid-export closure
  // (multitable/sheet-grid-export-closure.ts, services/sheet-grid-export-closure-service.ts, plugin-scope.ts and
  // the migration zzzz20261022150000). ERROR CODES and the constants that hold the code and its message — none is
  // read from process.env, and the closure has no switch: it is a per-sheet stamp the plugin sets through a host
  // port. EXACT, not a `MULTITABLE_GRID_EXPORT_` prefix, so a real flag added under that name later still reds.
  'MULTITABLE_GRID_EXPORT_CLOSED', // export-xlsx 403 refusal code on a stamped sheet, not a flag
  'MULTITABLE_GRID_EXPORT_CLOSED_CODE', // constant holding that code, not a flag
  'MULTITABLE_GRID_EXPORT_CLOSED_MESSAGE', // constant holding the refusal copy, not a flag
  'MULTITABLE_GRID_EXPORT_CLOSURE_OBJECT_NOT_PROJECT_SHEET', // close/read port refusal (422), not a flag
  'MULTITABLE_GRID_EXPORT_CLOSURE_SHEET_MISMATCH', // close/read port refusal (422), not a flag
  'MULTITABLE_GRID_EXPORT_CLOSURE_SHEET_INVALID', // close service refusal of a non-derived sheet id (422), not a flag
  'MULTITABLE_GRID_EXPORT_CLOSURE_UNAVAILABLE', // close service refusal when the column is missing (503), not a flag
  'MULTITABLE_GRID_EXPORT_CLOSURE_ROWS_PRESENT', // migration down() refusal code, not a flag
  // DingTalk todo-mirror (plan B, #5772/#5768): the CHECK-constraint status vocabulary constant
  // (migration zzzz20260916120000), not an env var — nobody reads it from process.env. The two real
  // flags, DINGTALK_TODO_MIRROR_ENABLED and DINGTALK_TODO_MIRROR_INTERVAL_MS, are registered in the
  // manifest instead.
  'DINGTALK_TODO_MIRROR_STATUSES',
])

// Default: every *.ts under packages/core-backend/src. `{ file }` greps ONE repo-relative file instead (a
// plugin reads its env flags in its own source, outside that tree).
// Pass regexes as arguments. cmd.exe treats shell single quotes as literal data.
const gitGrep = path.join(process.env.ProgramFiles ?? '', 'Git', 'usr', 'bin', 'grep.exe')
const grep = process.platform === 'win32' && path.isAbsolute(gitGrep) && existsSync(gitGrep) ? gitGrep : 'grep'

function grepFlagTokens(pattern, { file } = {}) {
  const target = path.join(REPO_ROOT, file ?? 'packages/core-backend/src')
  const args = file ? ['-hoE', pattern, target] : ['-rhoE', pattern, '--include=*.ts', target]
  let out = ''
  try {
    out = execFileSync(grep, args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (err) {
    throw new Error(`could not grep ${pattern} under ${target}: ${err.message}`, { cause: err })
  }
  return [...new Set(out.split('\n').map((s) => s.trim()).filter(Boolean))]
}

// The attendance plugin file whose leave cancel-round launch flag is registered here (see below).
const ATTENDANCE_PLUGIN_SOURCE = 'plugins/plugin-attendance/index.cjs'

function globalHistoryFlagsInSource() {
  const tokens = grepFlagTokens('MULTITABLE_[A-Z_0-9]+')
    .filter((t) => !t.endsWith('_')) // drop concatenation-prefix artifacts (MULTITABLE_ENABLE_, ..._SMTP_)
    .filter((t) => !NON_GH_PREFIXES.some((p) => t.startsWith(p)))
    .filter((t) => !NON_GH_EXACT.has(t))
  tokens.push(...grepFlagTokens('COMMERCIAL_LICENSE_[A-Z_0-9]+_ENABLED'))
  // E-learning V0.1 flags live in this same operator registry (AGENTS.md: every new env flag).
  // Restrict to *_ENABLED so constant names such as ELEARNING_FLAG_NAMES are not treated as flags,
  // plus the exact non-boolean names in ELEARNING_NON_BOOLEAN_FLAGS.
  const elearning = grepFlagTokens('ELEARNING_[A-Z_0-9]+')
    .filter((t) => t.endsWith('_ENABLED') || ELEARNING_NON_BOOLEAN_FLAGS.has(t))
  // DingTalk todo-mirror (plan B, #5772/#5768) flags live in this same operator registry (AGENTS.md:
  // every new env flag). Unlike the elearning family both real flags are needed (ENABLED and the
  // worker's INTERVAL_MS), so this is NOT restricted to *_ENABLED; DINGTALK_TODO_MIRROR_STATUSES (the
  // non-flag status-vocabulary constant) is excluded via NON_GH_EXACT instead.
  const dingtalkOpenIdReview = grepFlagTokens('DINGTALK_OPENID_REVIEW_[A-Z_0-9]+')
  const dingtalkTodoMirror = grepFlagTokens('DINGTALK_TODO_MIRROR_[A-Z_0-9]+')
    .filter((t) => !t.endsWith('_'))
    .filter((t) => !NON_GH_EXACT.has(t))
  // Task routes mount only when this flag is the exact string true (AGENTS.md: every new env flag).
  // The *_ENABLED rule keeps constant names out; the one non-boolean task knob is named exactly, the
  // same shape as ELEARNING_NON_BOOLEAN_FLAGS above.
  const tasks = grepFlagTokens('TASKS_[A-Z_0-9]+').filter((t) => t.endsWith('_ENABLED') || TASKS_NON_BOOLEAN_FLAGS.has(t))
  // Approval center read-state badges (test report 2026-10-08): default-OFF exact-'true' switches,
  // one family by name shape so a new badge switch joins the population as soon as source reads it.
  const approvalBadges = grepFlagTokens('APPROVAL_[A-Z_0-9]+_BADGE_ENABLED')
  tokens.push(...grepFlagTokens('APPROVAL_PERSONAL_[A-Z_0-9]+_ENABLED'))
  // 一个项目一张备料表 (ADR adr-stock-prep-project-sheets-20261008 S1, R-35): the FIRST flags in this
  // registry that are read by plugin-integration-core rather than by core-backend (AGENTS.md: every
  // new env flag is registered here; the ADR §8 names this manifest explicitly). One family by name
  // shape, scanned in the plugin's lib — the two keys are the switch and the G1 role list. Every
  // other MULTITABLE_STOCK_PREP_* the plugin reads predates this registry and stays out of scope, with one exception:
  // MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED (备料存档, registered 2026-12-06 by exact name, see
  // stockPrepMvpPersist below). The remaining pre-registry MULTITABLE_STOCK_PREP_* switches are still unregistered.
  // 人工补充行 B2 (ADR adr-stock-prep-manual-rows-20261030 §3.2 condition 5, §8 「B2 主机」 7): the HOST now reads the
  // switch too (multitable/stock-preparation-manual-rows-gate.ts), so both trees are scanned — the members-page precedent.
  const stockPrepProjectDelete = grepPluginFlagTokens('STOCK_PREPARATION_PROJECT_DELETE_[A-Z_0-9]*ENABLED')
  const stockPrepProjectSheets = [
    ...grepPluginFlagTokens('MULTITABLE_STOCK_PREP_PROJECT_SHEET[A-Z_0-9]*'),
    ...grepFlagTokens('MULTITABLE_STOCK_PREP_PROJECT_SHEET[A-Z_0-9]*'),
  ].filter((t) => !t.endsWith('_'))
  // 备料「成员与权限」(S5b, R-39): read by the plugin routes AND the host port, so both trees are scanned;
  // `_ENABLED` only, so the refusal code STOCK_PREP_MEMBERS_PAGE_DISABLED is not mistaken for a flag.
  const stockPrepMembersPage = [
    ...grepPluginFlagTokens('STOCK_PREP_MEMBERS_PAGE_[A-Z_0-9]*'),
    ...grepFlagTokens('STOCK_PREP_MEMBERS_PAGE_[A-Z_0-9]*'),
  ].filter((t) => t.endsWith('_ENABLED') && !t.endsWith('_ENABLED_ENV'))
  const qianReview = grepFlagTokens('QIAN_STOCK_REVIEW_TARGETS', { file: 'packages/core-backend/src/multitable/stock-preparation-bom-occurrence.ts' })
  const qianPublicModels = grepFlagTokens('STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED', { file: 'packages/core-backend/src/services/stock-prep-models.ts' })
  const qianEndpoints = grepFlagTokens('STOCK_PREP_ASSISTANT_ENDPOINTS', { file: 'packages/core-backend/src/services/qian-endpoints.ts' })
  const stockPrepBoardAssistant = grepFlagTokens('STOCK_PREP_BOARD_ASSISTANT_[A-Z_0-9]*ENABLED', { file: 'plugins/plugin-integration-core/lib/http-routes.cjs' })
  // 批次标识 BI-1b (R-65): the pull-batch switch, read by the plugin lanes helper only. PLUGIN LIB ONLY (planner
  // decision P-9): the host never reads it (ruling C10) and its band module names it in a comment, which would defeat
  // the phantom half if packages/core-backend/src were scanned. `_ENABLED` only, so the pull-batch error codes
  // (…_DISABLED, …_STORE_FAILED, …) and the `_ENV` constant are not mistaken for flags.
  const stockPrepPullBatch = grepPluginFlagTokens('STOCK_PREP_PULL_BATCH_[A-Z_0-9]*')
    .filter((t) => t.endsWith('_ENABLED') && !t.endsWith('_ENABLED_ENV'))
  // Batch-refresh step 6d-2a (R-91): the doubled-sheet repair switch, read by the plugin's repair library only (the host
  // never reads it). One family by name shape, PLUGIN LIB ONLY; `_ENABLED` only, so the `_ENV` constant and the
  // STOCK_PREP_SHEET_REPAIR_* refusal codes (which carry no MULTITABLE_ prefix) are not mistaken for flags.
  const stockPrepSheetRepair = grepPluginFlagTokens('MULTITABLE_STOCK_PREP_SHEET_REPAIR_[A-Z_0-9]*')
    .filter((t) => t.endsWith('_ENABLED') && !t.endsWith('_ENABLED_ENV'))
  // Pre-pilot fix batch 8(f) (R-91): the pilot declarations' DEPLOY-FILE key, read by the host's plugin runtime config.
  // Only this one _PATH key is scanned: its four sibling deploy-file keys predate this registry and stay out of scope.
  const stockPrepPilotPath = grepFlagTokens('INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH')
  // Owner ruling 2026-11-11 (R-91, option A): the W4 tenant-claim door, a pilot-enable precondition since readiness v6.
  // PLUGIN LIB, this one exact name (grep -o answers only the literal): the error codes that share its suffix
  // (…PROJECT_TARGET_TENANT_CLAIM_REQUIRED, the bare TENANT_CLAIM_REQUIRED) are not flags and never match it.
  const stockPrepTenantClaim = grepPluginFlagTokens('MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED')
  // 备料表格动作落表 (a production-write switch that predates this registry, registered 2026-12-06): PLUGIN LIB, this one
  // exact name, also read by the host. The refusal code STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_DISABLED has
  // a different prefix and suffix, so grep -o never answers it.
  const stockPrepMvpPersist = grepPluginFlagTokens('MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED')
  // Derive the reviewed owner-send switches from actual core reads, including phantom detection; the one
  // non-boolean YiDa knob (the D20 unbound test-target list) is named exactly, as the e-learning and task
  // families do, so a list flag that source stops reading is still reported as a phantom.
  const yidaOwner = grepFlagTokens('INTEGRATION_YIDA_[A-Z_0-9]+').filter((t) => t.endsWith('_ENABLED') || YIDA_NON_BOOLEAN_FLAGS.has(t))
  // YiDa 发料确认日期回写 (slice Y9a): the switch and the target list are read by the PLUGIN module
  // (lib/yida-issue-confirm-writeback.cjs), so this one family is scanned in the plugin lib, the members-page precedent.
  const yidaIssueConfirm = grepPluginFlagTokens('INTEGRATION_YIDA_ISSUE_CONFIRM_[A-Z_0-9]+').filter((t) => !t.endsWith('_'))
  const userRecycle = grepFlagTokens('USER_RECYCLE_[A-Z_0-9]+_ENABLED')
  const strictSessionLifetime = grepFlagTokens('EXTERNAL_LOGIN_STRICT_SESSION_MAX_AGE_SECONDS')
  const externalNotifications = grepFlagTokens('EXTERNAL_NOTIFICATION_[A-Z_0-9]+_ENABLED')
  const directoryDeprovision = grepFlagTokens('DIRECTORY_DEPROVISION_[A-Z_0-9]+_ENABLED')
  const localMemberProfile = grepFlagTokens('LOCAL_MEMBER_PROFILE_ENABLED')
  const employeeDirectory = grepFlagTokens('EMPLOYEE_DIRECTORY_[A-Z_0-9]+_ENABLED')
  // Continuous authorization of established realtime connections: one family by name shape.
  const realtimeRevalidation = grepFlagTokens('EXTERNAL_LOGIN_REALTIME_[A-Z_0-9]+_ENABLED')
  // #4196 Class-B outbound two-phase ledger switch (S0-c, AGENTS.md: every new env flag is registered
  // here). One family by name shape, scanned where the executor and retry-eligibility read it.
  const automationClassB = grepFlagTokens('AUTOMATION_CLASSB_[A-Z_0-9]+_ENABLED')
  // R-69 1b-ii (ADR §7): the four run_integration_job switches, one family by name shape. Three of them are
  // registered names with NO read point yet (their own test below pins that); the family scan sees the names
  // where automation-run-integration-job.ts declares them, so the registration is deliberate, not phantom.
  const integrationAutomationRun = grepFlagTokens('INTEGRATION_AUTOMATION_RUN_[A-Z_0-9]+_ENABLED')
  // iPaaS S1-b (ADR §7.8): read in the plugin's lib, which the default scan does not cover.
  const integrationAutomationCall = [grepPluginFlagTokens, grepFlagTokens].flatMap((grep) => grep('INTEGRATION_AUTOMATION_(CALL|ROW|STEP|BRANCH|LARGE)_[A-Z_0-9]+_ENABLED'))
  const integrationConnection = grepPluginFlagTokens('INTEGRATION_CONNECTION_[A-Z_0-9]+_ENABLED')
  // The leave cancel-round launch flag (AGENTS.md: every new env flag; reviewer finding F3, 2026-10-08) is
  // read by the attendance PLUGIN, not under packages/core-backend/src. Only this one family is scanned
  // there: the plugin's older env flags go through its lenient parseBoolean and are NOT registered here.
  const attendanceCancelRound = grepFlagTokens('ATTENDANCE_CANCEL_ROUND_[A-Z_0-9]+', { file: ATTENDANCE_PLUGIN_SOURCE })
    .filter((t) => t.endsWith('_ENABLED'))
  // Attendance org isolation (ADR §3.4, AOI-0): the `_V1` switch family, scanned as READS
  // (`process.env.ATTENDANCE_…_V1`) in the plugin entry and every non-test plugin lib file, so a name that
  // only survives in a comment or a message is not mistaken for a reader, and a new reader file joins the
  // population by itself. Today the family is exactly the shadow switch, the enforce switch and the job
  // fan-out switch; the plugin's older env flags (no `_V1` suffix) stay out of scope.
  const attendanceSessionOrg = [
    ...grepAttendanceEnvReads('ATTENDANCE_[A-Z_0-9]+_V1', attendancePluginSourceFiles()),
    ...grepAttendanceEnvReads('ATTENDANCE_[A-Z_0-9]+_V1', [ATTENDANCE_CORE_MEMBERSHIP]),
  ]
  return [...new Set([...tokens, ...elearning, ...dingtalkTodoMirror, ...dingtalkOpenIdReview, ...tasks, ...approvalBadges, ...stockPrepProjectSheets, ...stockPrepProjectDelete, ...stockPrepMembersPage, ...stockPrepBoardAssistant, ...qianEndpoints, ...qianPublicModels, ...qianReview, ...stockPrepPullBatch, ...stockPrepSheetRepair, ...stockPrepPilotPath, ...stockPrepTenantClaim, ...stockPrepMvpPersist, ...stockPrepSandboxFlagsInSource(), ...yidaOwner, ...yidaIssueConfirm, ...attendanceCancelRound, ...attendanceSessionOrg, ...userRecycle, ...strictSessionLifetime, ...externalNotifications, ...directoryDeprovision, ...employeeDirectory, ...localMemberProfile, ...realtimeRevalidation, ...automationClassB, ...integrationAutomationRun, ...integrationAutomationCall, ...integrationConnection])].sort()
}

test('realtime revalidation flag: source-derived discovery requires registration', () => {
  const key = 'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED'
  assert.deepEqual(grepFlagTokens('EXTERNAL_LOGIN_REALTIME_[A-Z_0-9]+_ENABLED'), [key])
  const discovered = globalHistoryFlagsInSource()
  assert.ok(discovered.includes(key))
  assert.ok(GLOBAL_HISTORY_FLAG_BY_KEY[key])
  const without = new Set(GLOBAL_HISTORY_FLAG_KEYS.filter((name) => name !== key))
  assert.deepEqual(discovered.filter((name) => !without.has(name)), [key])
})

test('realtime revalidation flag: manifest agrees with the actual exact-literal reader', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/realtime-authz/revalidation-flag.ts#isRealtimeRevalidationEnabled')
  assert.match(spec.purpose, /Default OFF/)
  const source = readRepoSource(spec.source.split('#')[0])
  const key = source.match(/export const REALTIME_REVALIDATION_FLAG = '([^']+)' as const/)?.[1]
  assert.equal(key, spec.key)
  const expression = source.match(/export function isRealtimeRevalidationEnabled\([^)]*\): boolean \{\s*return ([^\n]+)\n\}/)?.[1]
  assert.equal(expression, "env.EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED === 'true'")
  const runtime = new Function('env', `return ${expression}`)
  const matrix = ['true', undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on']
  assert.deepEqual(matrix.map((value) => runtime({ [key]: value })), [true, ...Array(11).fill(false)])
  for (const value of matrix) assert.equal(isActivated(spec, value), runtime({ [key]: value }))
})

test('credential-chain flag requires realtime revalidation to be exactly true', () => {
  const chain = 'DIRECTORY_DEPROVISION_REVOKE_CREDENTIALS_ENABLED'
  const realtime = 'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED'
  const violationIds = (flags) => evaluateFlagRules(flags).map((violation) => violation.id)
  const id = 'credential-chain-without-realtime-revalidation'
  assert.deepEqual(GLOBAL_HISTORY_FLAG_BY_KEY[chain].dependsOn, [realtime])
  assert.ok(violationIds({ [chain]: 'true' }).includes(id))
  for (const value of ['', 'false', 'TRUE', ' true', 'true ', '1', 'yes']) {
    assert.ok(violationIds({ [chain]: 'true', [realtime]: value }).includes(id), `realtime=${JSON.stringify(value)}`)
  }
  assert.ok(!violationIds({ [chain]: 'true', [realtime]: 'true' }).includes(id))
  assert.ok(!violationIds({ [realtime]: 'true' }).includes(id))
  assert.ok(!violationIds({ [chain]: 'TRUE' }).includes(id))
  assert.ok(!violationIds({}).includes(id))
})

test('directory deprovision credential flag: source-derived discovery requires registration', () => {
  const key = 'DIRECTORY_DEPROVISION_REVOKE_CREDENTIALS_ENABLED'
  assert.deepEqual(grepFlagTokens('DIRECTORY_DEPROVISION_[A-Z_0-9]+_ENABLED'), [key])
  const discovered = globalHistoryFlagsInSource()
  assert.ok(discovered.includes(key))
  assert.ok(GLOBAL_HISTORY_FLAG_BY_KEY[key])
  const without = new Set(GLOBAL_HISTORY_FLAG_KEYS.filter((name) => name !== key))
  assert.deepEqual(discovered.filter((name) => !without.has(name)), [key])
})

test('directory deprovision credential flag: manifest agrees with the actual exact-literal reader', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.DIRECTORY_DEPROVISION_REVOKE_CREDENTIALS_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, ['EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED'])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/auth/strict-credential-chain.ts#credentialRevocationFlagOn')
  assert.match(spec.purpose, /Default OFF/)
  const source = readRepoSource(spec.source.split('#')[0])
  const key = source.match(/export const CREDENTIAL_REVOCATION_FLAG = '([^']+)'/)?.[1]
  assert.equal(key, spec.key)
  const expression = source.match(/export function credentialRevocationFlagOn\([^)]*\): boolean \{\s*return ([^\n]+)\n\}/)?.[1]
  assert.equal(expression, "env[CREDENTIAL_REVOCATION_FLAG] === 'true'")
  const runtime = new Function('env', 'CREDENTIAL_REVOCATION_FLAG', `return ${expression}`)
  const matrix = ['true', undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on']
  assert.deepEqual(matrix.map((value) => runtime({ [key]: value }, key)), [true, ...Array(11).fill(false)])
  for (const value of matrix) assert.equal(isActivated(spec, value), runtime({ [key]: value }, key))
})

// #4196 Class-B outbound ledger switch (S0-c): default OFF, exact literal only, danger high, sourced from its
// exported predicate; the purpose names both migrations the ON path depends on, as they are on disk.
test('AUTOMATION_CLASSB_OUTBOUND_ENABLED manifest entry: exact true, danger high, predicate source, migrations on disk', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.AUTOMATION_CLASSB_OUTBOUND_ENABLED
  assert.ok(spec, 'AUTOMATION_CLASSB_OUTBOUND_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/multitable/automation-outbound-intent.ts#isClassBOutboundEnabled')
  const module = readFileSync(path.join(REPO_ROOT, spec.source.split('#')[0]), 'utf8')
  assert.match(module, /export function isClassBOutboundEnabled\(/)
  assert.ok(module.includes("env.AUTOMATION_CLASSB_OUTBOUND_ENABLED === 'true'"), 'the reader compares the exact literal')
  const migrationsDir = path.join(REPO_ROOT, 'packages/core-backend/src/db/migrations')
  for (const pattern of [/^zzzz\d{14}_create_automation_outbound_intent\.ts$/, /^zzzz\d{14}_outbound_intent_attempt_lease_target_key\.ts$/]) {
    const onDisk = readdirSync(migrationsDir).filter((name) => pattern.test(name))
    assert.equal(onDisk.length, 1, `${pattern} on disk exactly once`)
    assert.ok(spec.purpose.includes(onDisk[0].slice(0, 'zzzz00000000000000'.length)), `purpose names ${onDisk[0]}`)
  }
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false)
})

test('recycle sweeper manifest requires exact true and matches the runtime source', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.USER_RECYCLE_SWEEPER_ENABLED
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.danger, 'high')
  assert.equal(spec.source, 'packages/core-backend/src/admin/user-recycle-scheduler.ts#startUserRecycleSweeper')
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', '1', 'TRUE', ' true', 'true ']) assert.equal(isActivated(spec, value), false)
})

function grepPluginFlagTokens(pattern) {
  const libDir = path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib')
  let out = ''
  try {
    out = execFileSync(grep, ['-rhoE', pattern, '--include=*.cjs', libDir], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (err) {
    throw new Error(`could not grep ${pattern} under ${libDir}: ${err.message}`)
  }
  return [...new Set(out.split('\n').map((s) => s.trim()).filter(Boolean))]
}

test('leave cancel-round launch flag: registered against the plugin reader, exact literal true only', () => {
  const key = 'ATTENDANCE_CANCEL_ROUND_ENTRY_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec, `${key} must be registered in the manifest`)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'the reader neither trims nor folds case')
  assert.equal(spec.source, `${ATTENDANCE_PLUGIN_SOURCE}#isAttendanceCancelRoundEntryEnabled`)
  // The activation value is the reader's own comparison, read from source: a reader that goes back to the
  // plugin's lenient parseBoolean (trim + lowercase; 'true' / '1' / 'yes') fails here as well.
  const plugin = readFileSync(path.join(REPO_ROOT, ATTENDANCE_PLUGIN_SOURCE), 'utf8')
  const reader = /\nfunction isAttendanceCancelRoundEntryEnabled\(\) \{\n([\s\S]*?)\n\}\n/.exec(plugin)
  assert.ok(reader, 'the plugin reader isAttendanceCancelRoundEntryEnabled must be found')
  assert.equal(reader[1].trim(), `return process.env.${key} === 'true'`)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', 'True', ' true', 'true ', '1', 'yes']) {
    assert.equal(isActivated(spec, value), false, `${JSON.stringify(value)} must not activate`)
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${JSON.stringify(value)} is reported as a misconfigured truthy value`)
  }
  for (const value of [undefined, '', 'false']) assert.equal(isActivated(spec, value), false)
})

// Attendance org isolation (ADR census-and-adr v3.1 §3.4, AOI-0). Reads of the plugin's `_V1` switches in the
// entry file and every non-test lib file: `process.env.NAME` only, so a name in a comment or a message is not a
// reader. Node's own file APIs, not grep, so the scan reads the same bytes on every platform.
const ATTENDANCE_CORE_MEMBERSHIP = 'packages/core-backend/src/attendance/notification-membership.ts'
const ATTENDANCE_PLUGIN_LIB_DIR = 'plugins/plugin-attendance/lib'
const ATTENDANCE_SESSION_ORG_LIB = `${ATTENDANCE_PLUGIN_LIB_DIR}/attendance-session-org.cjs`

function attendancePluginSourceFiles() {
  const libFiles = readdirSync(path.join(REPO_ROOT, ATTENDANCE_PLUGIN_LIB_DIR))
    .filter((name) => name.endsWith('.cjs') && !name.includes('.test.'))
    .sort()
    .map((name) => `${ATTENDANCE_PLUGIN_LIB_DIR}/${name}`)
  return [ATTENDANCE_PLUGIN_SOURCE, ...libFiles]
}

function grepAttendanceEnvReads(namePattern, files) {
  const pattern = new RegExp(`process\\.env\\.(${namePattern})(?![A-Z_0-9])`, 'g')
  const names = new Set()
  for (const file of files) {
    const text = readFileSync(path.join(REPO_ROOT, file), 'utf8')
    for (const match of text.matchAll(pattern)) names.add(match[1])
  }
  return [...names].sort()
}

function readAttendanceLibFunctionBody(file, name) {
  const source = readFileSync(path.join(REPO_ROOT, file), 'utf8').replace(/\r\n/g, '\n')
  const match = new RegExp(`\\nfunction ${name}\\(\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`).exec(source)
  return match ? match[1].trim() : null
}

test('attendance org isolation: the _V1 read scan finds exactly the three registered switches', () => {
  assert.deepEqual(grepAttendanceEnvReads('ATTENDANCE_[A-Z_0-9]+_V1', [ATTENDANCE_CORE_MEMBERSHIP]), ['ATTENDANCE_SESSION_ORG_ENFORCE_V1'])
  assert.deepEqual(grepAttendanceEnvReads('ATTENDANCE_[A-Z_0-9]+_V1', attendancePluginSourceFiles()), [
    'ATTENDANCE_JOB_ORG_FANOUT_V1',
    'ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1',
    'ATTENDANCE_SESSION_ORG_ENFORCE_V1',
  ])
})

test('attendance org isolation: core reads only the registered enforce switch at its canonical site', () => {
  const coreDir = 'packages/core-backend/src'
  const flags = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1|ATTENDANCE_SESSION_ORG_SHADOW_V2|ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1'
  const reads = new RegExp(`\\bprocess\\s*\\.\\s*env\\s*(?:\\.\\s*(${flags})(?![\\w$])|\\[\\s*(['"])(${flags})\\2\\s*\\])`, 'g')
  const hits = []
  for (const filename of readdirSync(path.join(REPO_ROOT, coreDir), { recursive: true })) {
    if (!/\.(?:[cm]?[jt]sx?|vue)$/.test(filename)) continue
    const file = `${coreDir}/${filename.split(path.sep).join('/')}`
    for (const match of readRepoSource(file).matchAll(reads)) {
      hits.push([file, match[1] ?? match[3]])
    }
  }
  assert.deepEqual(hits, [[ATTENDANCE_CORE_MEMBERSHIP, 'ATTENDANCE_SESSION_ORG_ENFORCE_V1']])
})

test('attendance org isolation: enforce and job fan-out switches are exact literal true at their readers', () => {
  for (const [key, reader] of [
    ['ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'readAttendanceSessionOrgEnforceFlagV1'],
    ['ATTENDANCE_JOB_ORG_FANOUT_V1', 'readAttendanceJobOrgFanoutFlagV1'],
  ]) {
    const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
    assert.ok(spec, `${key} must be registered in the manifest`)
    assert.equal(spec.type, 'boolean')
    assert.equal(spec.activationValue, 'true')
    assert.equal(spec.caseInsensitive, undefined, 'the reader neither trims nor folds case')
    assert.equal(spec.danger, 'high')
    assert.deepEqual(spec.dependsOn, [], 'neither switch depends on the other (ADR §2.6, §3.4)')
    assert.deepEqual(spec.conflictsWith, [])
    const sources = [`${ATTENDANCE_SESSION_ORG_LIB}#${reader}`]
    if (key === 'ATTENDANCE_SESSION_ORG_ENFORCE_V1') {
      sources.push(`${ATTENDANCE_CORE_MEMBERSHIP}#${reader}`)
      assert.ok(readRepoSource(ATTENDANCE_CORE_MEMBERSHIP).includes(`export function ${reader}(): boolean {\n  return process.env.${key} === 'true'\n}`))
      // The waits of a field edit without a limit of their own: its sheet's fence and, for a link field, those of the sheets it links to.
      assert.match(spec.purpose, /waits for the fence of its sheet and, with MULTITABLE_ENABLE_WRITER_FENCE on, a delete, un-create or undelete of a link field also for the fences of the sheets it links to\. These waits have no limit/)
    }
    assert.deepEqual(spec.source.split('; '), sources)
    // The reader's own comparison, read from source: a reader that trims, folds case or goes through the
    // plugin's lenient parseBoolean fails here.
    assert.equal(readAttendanceLibFunctionBody(ATTENDANCE_SESSION_ORG_LIB, reader), `return process.env.${key} === 'true'`)
    assert.equal(isActivated(spec, 'true'), true)
    for (const value of ['TRUE', 'True', ' true', 'true ', '1', 'yes']) {
      assert.equal(isActivated(spec, value), false, `${JSON.stringify(value)} must not activate`)
    }
    for (const value of [undefined, '', 'false']) assert.equal(isActivated(spec, value), false)
  }
})

test('attendance org isolation: the shadow switch is an enum read once through its trimming parser', () => {
  const key = 'ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec, `${key} must be registered in the manifest`)
  assert.equal(spec.type, 'enum')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(isActivated(spec, 'shadow'), false, 'an enum never participates in activation rules')
  const plugin = readFileSync(path.join(REPO_ROOT, ATTENDANCE_PLUGIN_SOURCE), 'utf8').replace(/\r\n/g, '\n')
  const reads = plugin.match(/process\.env\.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1(?![A-Z_0-9])/g) ?? []
  assert.equal(reads.length, 1, 'one read, at activation')
  assert.match(
    plugin,
    /parseAttendanceOrgResolutionShadowModeV1\(\n\s+process\.env\.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1,\n\s+\)/,
  )
})

// Delegation rollouts. `_ENABLED` keeps the refusal code
// DELEGATED_SCOPE_EXACT_DEPARTMENT_DISABLED and the include_children migration
// constants out of the flag population.
function delegatedScopeTokensInSource() {
  return grepFlagTokens('DELEGATED_SCOPE_[A-Z_0-9]+').sort()
}

function delegatedScopeFlagsInSource() {
  return delegatedScopeTokensInSource().filter((t) => t.endsWith('_ENABLED')).sort()
}

test('delegated scope flags: the read-site scan finds both registered keys and excludes refusal codes', () => {
  assert.deepEqual(delegatedScopeFlagsInSource(), ['DELEGATED_SCOPE_ACTIVATION_ENABLED', 'DELEGATED_SCOPE_EXACT_DEPARTMENT_ENABLED'])
  const all = delegatedScopeTokensInSource()
  assert.ok(all.includes('DELEGATED_SCOPE_EXACT_DEPARTMENT_DISABLED'), 'the refusal code shares the prefix and must be scanned')
  assert.ok(all.some((t) => !t.endsWith('_ENABLED')), 'the suffix filter is what excludes non-flags')
  assert.ok(delegatedScopeFlagsInSource().every((t) => GLOBAL_HISTORY_FLAG_KEYS.includes(t)))
})


test('DELEGATED_SCOPE_ACTIVATION_ENABLED: exact true and independent from department precision', () => {
  const key = 'DELEGATED_SCOPE_ACTIVATION_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.equal(spec.source, 'packages/core-backend/src/admin/delegated-scope-activation.ts#isDelegatedScopeActivationEnabled')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  const source = readRepoSource(spec.source.split('#')[0])
  assert.match(source, /return process\.env\.DELEGATED_SCOPE_ACTIVATION_ENABLED === 'true'/)
  assert.match(spec.purpose, /still enforces all stored stops/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', 'TRUE', ' true', 'true ', '1', 'yes']) {
    assert.equal(isActivated(spec, value), false)
  }
})

test('DELEGATED_SCOPE_EXACT_DEPARTMENT_ENABLED: exact true, danger high, independent, predicate compares the literal', () => {
  const key = 'DELEGATED_SCOPE_EXACT_DEPARTMENT_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec, `${key} must be registered in the manifest`)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'byte-exact: the reader neither trims nor lowercases')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/admin/delegated-scope-rollout.ts#isDelegatedScopeExactDepartmentEnabled')
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isDelegatedScopeExactDepartmentEnabled\(/)
  assert.ok(module.includes(`env.${key} === 'true'`), 'the reader compares the exact literal (no trim, no lowercase)')
  assert.doesNotMatch(module, /toLowerCase\(\)|\.trim\(\)/, 'the reader must not fold case or trim')
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /byte-exact/)
  assert.match(spec.purpose, /no trim/)
  assert.match(spec.purpose, /three write sinks/)
  assert.match(spec.purpose, /DELEGATED_SCOPE_EXACT_DEPARTMENT_DISABLED/)
  assert.match(spec.purpose, /no audit/)
  assert.match(spec.purpose, /replace does not delete/)
  assert.match(spec.purpose, /Readers are not gated/)
  assert.match(spec.purpose, /does not rewrite a stored false/)
  assert.match(spec.purpose, /explicit true and unassign remain/)
  assert.match(spec.purpose, /existing false is preserved/)
  assert.match(spec.purpose, /still defaults to true/)
  assert.match(spec.purpose, /separate owner decision/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', ' true ', '1', 'yes', 'on']) {
    assert.equal(isActivated(spec, value), false, String(value))
  }
  for (const value of ['TRUE', '1', 'yes', 'on']) {
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${value} looks on but is not the exact literal`)
  }
  assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  assert.equal(isMisconfiguredTruthy(spec, ''), false)
  assert.equal(isMisconfiguredTruthy(spec, undefined), false)
})

// MO-S1: the older switches the strict-mode readiness report reads, each derived from the file that reads it, so a name
// that stops being read there reds as a phantom (MULTI_ORG_* is covered by the multi-organization family below).
const MULTI_ORG_STRICT_READS = [
  ['DINGTALK_AUTH_AUTO_LINK_EMAIL', 'packages/core-backend/src/auth/dingtalk-account-admission-flags.ts'],
  ['DINGTALK_AUTH_AUTO_PROVISION', 'packages/core-backend/src/auth/dingtalk-account-admission-flags.ts'],
  ['DINGTALK_ALLOWED_CORP_IDS', 'packages/core-backend/src/integrations/dingtalk/runtime-policy.ts'],
  ['DINGTALK_CONTAINER_LOGIN_ENABLED', 'packages/core-backend/src/auth/dingtalk-container-login-flag.ts'],
  ['DIRECTORY_DEPROVISION_ENABLED', 'packages/core-backend/src/directory/deprovision-flag.ts'],
  ['APPROVAL_S1_ORG_PIN_ENABLED', 'packages/core-backend/src/services/approval-instance-readability.ts'],
  ['ENABLE_PLM', 'packages/core-backend/src/config/product-mode.ts'],
  // PRODUCT_MODE is not a flag: it is the context ENABLE_PLM is judged in (GLOBAL_HISTORY_CONTEXT_KEYS).
  ['RBAC_BYPASS', ATTENDANCE_PLUGIN_SOURCE],
  ['ENABLE_METRICS_STREAM', 'packages/core-backend/src/services/metrics-stream-flag.ts'],
]

function multiOrgStrictFlagsInSource() {
  return MULTI_ORG_STRICT_READS
    .filter(([key, file]) => new RegExp(`(?:\\benv\\.|BooleanEnv\\(')${key}\\b`).test(readRepoSource(file)))
    .map(([key]) => key)
}

test('MO-S1 switches: every one is read where the manifest says, and discovered from there', () => {
  const discovered = multiOrgStrictFlagsInSource()
  assert.deepEqual(discovered, MULTI_ORG_STRICT_READS.map(([key]) => key))
  for (const key of discovered) assert.ok(GLOBAL_HISTORY_FLAG_BY_KEY[key], `${key} is not registered`)
})

test('MULTI_ORG_ENABLED rules (MO-S1): needs its three prerequisites, excludes unscoped login, bypass and PLM', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTI_ORG_ENABLED
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.danger, 'high')
  for (const value of [undefined, '', 'TRUE', '1', 'yes', ' true']) assert.equal(isActivated(spec, value), false, String(value))
  const good = {
    MULTI_ORG_ENABLED: 'true',
    MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED: 'true',
    DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED: 'true',
    EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED: 'true',
    ENABLE_PLM: 'false',
  }
  const ids = (flags) => evaluateFlagRules(flags).map((violation) => violation.id)
  const missing = 'multi-org-without-prerequisites'
  const unscoped = 'multi-org-with-unscoped-login-or-bypass'
  assert.ok(!ids(good).includes(missing) && !ids(good).includes(unscoped))
  for (const key of spec.dependsOn) assert.ok(ids({ ...good, [key]: undefined }).includes(missing), key)
  assert.ok(ids({ ...good, DINGTALK_AUTH_AUTO_LINK_EMAIL: 'yes' }).includes(unscoped))
  assert.ok(ids({ ...good, DINGTALK_AUTH_AUTO_PROVISION: 'on' }).includes(unscoped))
  assert.ok(ids({ ...good, RBAC_BYPASS: 'true' }).includes(unscoped))
  assert.ok(ids({ ...good, ENABLE_METRICS_STREAM: 'true' }).includes(unscoped))
  assert.ok(!ids({ ...good, ENABLE_METRICS_STREAM: 'TRUE' }).includes(unscoped), 'the metrics stream takes the exact literal only')
  assert.ok(ids({ ...good, ENABLE_PLM: undefined }).includes(unscoped), 'PLM is on when unset')
  assert.ok(!ids({ ...good, MULTI_ORG_ENABLED: 'false', ENABLE_PLM: undefined }).includes(unscoped))
  // The attendance product mode turns PLM off whatever ENABLE_PLM says (N1): no conflict there, only there.
  for (const PRODUCT_MODE of ['attendance', 'attendance-focused']) {
    for (const ENABLE_PLM of [undefined, 'true', 'false']) assert.ok(!ids({ ...good, ENABLE_PLM, PRODUCT_MODE }).includes(unscoped), `${PRODUCT_MODE} ${ENABLE_PLM}`)
  }
  for (const PRODUCT_MODE of [undefined, 'platform', 'plm-workbench', 'Attendance', ' attendance']) {
    assert.ok(ids({ ...good, ENABLE_PLM: undefined, PRODUCT_MODE }).includes(unscoped), String(PRODUCT_MODE))
  }
  assert.deepEqual(GLOBAL_HISTORY_CONTEXT_KEYS, ['PRODUCT_MODE'])
  assert.match(readRepoSource('packages/core-backend/src/config/product-mode.ts'), /process\.env\.PRODUCT_MODE/)
})

test('DINGTALK_ALLOWED_CORP_IDS counts entries the way the runtime splits them: commas or white space, each once', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.DINGTALK_ALLOWED_CORP_IDS
  assert.equal(spec.listEncoding, 'comma-or-space-set')
  assert.equal(renderFlagValueForOperator(spec, 'corp-a corp-b\tcorp-a,,corp-c\n'), 'set(count=3)')
  assert.equal(renderFlagValueForOperator(spec, '  , '), 'set(count=0)')
  assert.match(readRepoSource('packages/core-backend/src/integrations/dingtalk/runtime-policy.ts'), /\.split\(\/\[\\s,\]\+\/\)/)
})

test('completeness (source-derived, non-tautological): manifest covers every Global-History flag read in packages/core-backend/src, plus plugins/plugin-attendance/index.cjs for the ATTENDANCE_CANCEL_ROUND_ family', () => {
  const sourceGH = [...new Set([...globalHistoryFlagsInSource(), ...automationFlagsInSource(), ...dingtalkIntegrationScopedFlagsInSource(), ...securityActionFlagsInSource(), ...directoryIntegrationCapabilitiesFlagsInSource(), ...userNotificationFlagsInSource(), ...approvalRoutingFlagsInSource(), ...multiOrgFlagsInSource(), ...delegatedScopeFlagsInSource(), ...grepFlagTokens('ACCOUNT_CENTER_READ_ENABLED'), ...grepFlagTokens('ACCOUNT_LOCALE_ENABLED'), ...grepFlagTokens('BUSINESS_ASSISTANT_ENABLED'), ...grepFlagTokens('ATTENDANCE_APPROVAL_CENTER_ENABLED'), ...grepFlagTokens('AUTH_SELF_REGISTRATION_ENABLED'), ...grepFlagTokens('AUTH_TRUSTED_PROXY_COUNT'), ...grepFlagTokens('APPROVAL_BREACH_DINGTALK_DESTINATIONS'), ...multiOrgStrictFlagsInSource()])].sort()
  assert.ok(
    sourceGH.length >= 20,
    `expected >=20 Global-History flags derived from source, got ${sourceGH.length} — the denylist is too broad or grep broke`,
  )
  const manifestKeys = new Set(GLOBAL_HISTORY_FLAG_KEYS)
  const missing = sourceGH.filter((f) => !manifestKeys.has(f))
  assert.deepEqual(
    missing,
    [],
    `source reads Global-History flags MISSING from the manifest — add each to global-history-flag-manifest.mjs (or, if genuinely out of scope, to NON_GH_PREFIXES/NON_GH_EXACT with a reason): ${missing.join(', ')}`,
  )
  const sourceSet = new Set(sourceGH)
  const phantom = GLOBAL_HISTORY_FLAG_MANIFEST
    .filter((spec) => !sourceSet.has(spec.key) && !hasVerifiedViteFlagSource(spec))
    .map((spec) => spec.key)
  assert.deepEqual(
    phantom,
    [],
    `manifest lists flags NOT read anywhere in the scanned sources (packages/core-backend/src, and ${ATTENDANCE_PLUGIN_SOURCE} for the ATTENDANCE_CANCEL_ROUND_ family) (stale or typo'd key): ${phantom.join(', ')}`,
  )
  // every spec carries a non-empty source citation — a rule with no citation is not verified
  for (const spec of GLOBAL_HISTORY_FLAG_MANIFEST) {
    assert.ok(spec.source && spec.source.length > 0, `${spec.key} has no source citation`)
  }
})

// ── R1: lossy double-gate ──────────────────────────────────────────────────────────────────────────

test('R1 lossy-without-base: LOSSY on + base off fires the named violation', () => {
  const ids = violationIds({
    MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY: 'true',
    MULTITABLE_ENABLE_FIELD_RETYPE_REVERT: 'false',
  })
  assert.ok(ids.includes('lossy-without-base'), `expected lossy-without-base, got ${ids.join(',')}`)
})

test('R1 lossy-without-base: LOSSY on + base UNSET also fires (unset is not activated)', () => {
  const ids = violationIds({ MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY: 'true' })
  assert.ok(ids.includes('lossy-without-base'))
})

test('R1 positive control: LOSSY on + base on does NOT fire', () => {
  const ids = violationIds({
    MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY: 'true',
    MULTITABLE_ENABLE_FIELD_RETYPE_REVERT: 'true',
  })
  assert.ok(!ids.includes('lossy-without-base'), `unexpected violation: ${ids.join(',')}`)
})

test('R1 positive control: LOSSY off never fires regardless of base', () => {
  assert.equal(
    violationIds({ MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY: 'false', MULTITABLE_ENABLE_FIELD_RETYPE_REVERT: 'false' }).includes(
      'lossy-without-base',
    ),
    false,
  )
})

// ── R2: side-door needs capture ────────────────────────────────────────────────────────────────────

test('R2 side-door-without-capture: SIDE_DOOR on + CAPTURE off fires the named violation', () => {
  const ids = violationIds({
    MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED: 'true',
    MULTITABLE_TOMBSTONE_CAPTURE_ENABLED: 'false',
  })
  assert.ok(ids.includes('side-door-without-capture'), `expected side-door-without-capture, got ${ids.join(',')}`)
})

test('R2 positive control: SIDE_DOOR on + CAPTURE on does NOT fire', () => {
  const ids = violationIds({
    MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED: 'true',
    MULTITABLE_TOMBSTONE_CAPTURE_ENABLED: 'true',
  })
  assert.ok(!ids.includes('side-door-without-capture'), `unexpected violation: ${ids.join(',')}`)
})

test('R2 positive control: SIDE_DOOR off never fires regardless of capture', () => {
  assert.equal(
    violationIds({ MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED: 'false', MULTITABLE_TOMBSTONE_CAPTURE_ENABLED: 'false' }).includes(
      'side-door-without-capture',
    ),
    false,
  )
})

// ── R3: exact-anchor Revert/Reset vs retention STOP-SHIP ───────────────────────────────────────────

test('R3 sheet-revert-intent-with-retention-on: SHEET_REVERT on + retention active (\'1\') fires', () => {
  const ids = violationIds({
    MULTITABLE_ENABLE_SHEET_REVERT: 'true',
    MULTITABLE_META_REVISION_RETENTION_ENABLED: '1',
  })
  assert.ok(ids.includes('sheet-revert-intent-with-retention-on'), `expected sheet-revert conflict, got ${ids.join(',')}`)
})

test('R3 pit-reset-intent-with-retention-on: PIT_RESET on + retention active (\'1\') fires', () => {
  const ids = violationIds({
    MULTITABLE_ENABLE_PIT_RESET: 'true',
    MULTITABLE_META_REVISION_RETENTION_ENABLED: '1',
  })
  assert.ok(ids.includes('pit-reset-intent-with-retention-on'), `expected pit-reset conflict, got ${ids.join(',')}`)
})

test("R3 footgun regression guard: retention='true' does NOT count as active (exact-match, not the loose heuristic)", () => {
  // This is the exact bug the o2-ladder doc + the old flag-status helper's loose TRUE_VALUES heuristic
  // could produce: 'true' looks truthy but meta-revision-retention.ts:60 requires the EXACT string '1'.
  const ids = violationIds({
    MULTITABLE_ENABLE_PIT_RESET: 'true',
    MULTITABLE_META_REVISION_RETENTION_ENABLED: 'true',
  })
  assert.ok(
    !ids.includes('pit-reset-intent-with-retention-on'),
    `retention='true' must NOT activate retention (needs exact '1'), so no conflict should fire; got ${ids.join(',')}`,
  )
})

test('R3 positive control: PIT_RESET on + retention off/unset does NOT fire', () => {
  assert.equal(violationIds({ MULTITABLE_ENABLE_PIT_RESET: 'true' }).includes('pit-reset-intent-with-retention-on'), false)
})

test('R3 positive control: SHEET_REVERT on + retention off/unset does NOT fire', () => {
  assert.equal(violationIds({ MULTITABLE_ENABLE_SHEET_REVERT: 'true' }).includes('sheet-revert-intent-with-retention-on'), false)
})

test('R3 positive control: retention active alone (no Revert/Reset gate) does NOT fire', () => {
  const ids = violationIds({ MULTITABLE_META_REVISION_RETENTION_ENABLED: '1' })
  assert.equal(ids.includes('sheet-revert-intent-with-retention-on'), false)
  assert.equal(ids.includes('pit-reset-intent-with-retention-on'), false)
})

test('R3 PIT_RESET activation is case-insensitive + trimmed (matches univer-meta.ts PIT_RESET_ENABLED)', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_ENABLE_PIT_RESET
  assert.equal(isActivated(spec, ' TRUE '), true)
  assert.equal(isActivated(spec, 'True'), true)
  const ids = violationIds({ MULTITABLE_ENABLE_PIT_RESET: 'TRUE', MULTITABLE_META_REVISION_RETENTION_ENABLED: '1' })
  assert.ok(ids.includes('pit-reset-intent-with-retention-on'))
})

// ── R4: retention activation string footgun (surfaced as a per-flag advisory, not a strict violation) ─

test("R4 retention requires exact '1'; '1' activates, 'true'/'yes'/'on' do not", () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_META_REVISION_RETENTION_ENABLED
  assert.equal(isActivated(spec, '1'), true)
  assert.equal(isActivated(spec, 'true'), false)
  assert.equal(isActivated(spec, 'yes'), false)
  assert.equal(isActivated(spec, 'on'), false)
  assert.equal(isActivated(spec, ' 1 '), false)
  assert.equal(isActivated(spec, '1 '), false)
})

test('R3 reciprocal manifest metadata keeps Revert/Reset and retention conflictsWith symmetric', () => {
  const revert = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_ENABLE_SHEET_REVERT
  const reset = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_ENABLE_PIT_RESET
  const retention = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_META_REVISION_RETENTION_ENABLED
  assert.ok(revert.conflictsWith.includes(retention.key), 'Revert must declare retention as a conflict')
  assert.ok(retention.conflictsWith.includes(revert.key), 'retention must declare Revert as a conflict')
  assert.ok(reset.conflictsWith.includes(retention.key), 'PIT Reset must declare retention as a conflict')
  assert.ok(retention.conflictsWith.includes(reset.key), 'retention must declare PIT Reset as a conflict')
})

test('R4 isMisconfiguredTruthy flags retention=true (should be 1) and PIT_RESET=1 (should be true)', () => {
  const retentionSpec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_META_REVISION_RETENTION_ENABLED
  assert.equal(isMisconfiguredTruthy(retentionSpec, 'true'), true)
  assert.equal(isMisconfiguredTruthy(retentionSpec, '1'), false) // correctly activated, not misconfigured

  const pitResetSpec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_ENABLE_PIT_RESET
  assert.equal(isMisconfiguredTruthy(pitResetSpec, '1'), true)
  assert.equal(isMisconfiguredTruthy(pitResetSpec, 'true'), false) // correctly activated, not misconfigured
})

test('R4 isMisconfiguredTruthy is false for empty/absent values (nothing to warn about)', () => {
  const retentionSpec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_META_REVISION_RETENTION_ENABLED
  assert.equal(isMisconfiguredTruthy(retentionSpec, ''), false)
  assert.equal(isMisconfiguredTruthy(retentionSpec, undefined), false)
  assert.equal(isMisconfiguredTruthy(retentionSpec, null), false)
  assert.equal(isMisconfiguredTruthy(retentionSpec, 'false'), false)
})

// ── Recovery archive runtime gate ───────────────────────────────────────────────────────────────────

test('recovery archive flag is exact-case-sensitive, fence-dependent, and has no retention conflict', () => {
  const archive = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_RECOVERY_ARCHIVE_ENABLED
  assert.deepEqual(
    {
      key: archive.key,
      type: archive.type,
      activationValue: archive.activationValue,
      caseInsensitive: archive.caseInsensitive,
      dependsOn: archive.dependsOn,
      conflictsWith: archive.conflictsWith,
      danger: archive.danger,
      source: archive.source,
    },
    {
      key: 'MULTITABLE_RECOVERY_ARCHIVE_ENABLED',
      type: 'boolean',
      activationValue: 'true',
      caseInsensitive: undefined,
      dependsOn: ['MULTITABLE_ENABLE_WRITER_FENCE'],
      conflictsWith: [],
      danger: 'medium',
      source: 'packages/core-backend/src/multitable/recovery-archive-contract.ts#isMultitableRecoveryArchiveEnabled',
    },
  )
  assert.equal(isActivated(archive, 'true'), true)
  for (const value of [undefined, 'false', 'TRUE', ' true ', 'true ', ' true']) {
    assert.equal(isActivated(archive, value), false, `archive flag must remain OFF for ${String(value)}`)
  }
  assert.match(archive.purpose, /dedicated local launcher/i)
  assert.match(archive.purpose, /ordinary server startup without an injected archive composition refuses ON/i)
  assert.match(archive.purpose, /no retention conflict/i)
})

test('recovery archive requires the exact writer-fence literal used by its worker', () => {
  const fence = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_ENABLE_WRITER_FENCE
  assert.equal(isActivated(fence, 'TRUE'), true)
  for (const value of [undefined, 'false', 'TRUE', ' true ']) {
    const violations = evaluateFlagRules({
      MULTITABLE_RECOVERY_ARCHIVE_ENABLED: 'true',
      MULTITABLE_ENABLE_WRITER_FENCE: value,
    })
    assert.deepEqual(violations.map(({ id, flag, missing }) => ({ id, flag, missing })), [{
      id: 'archive-without-exact-writer-fence',
      flag: 'MULTITABLE_RECOVERY_ARCHIVE_ENABLED',
      missing: ['MULTITABLE_ENABLE_WRITER_FENCE'],
    }], String(value))
  }
  assert.deepEqual(evaluateFlagRules({
    MULTITABLE_RECOVERY_ARCHIVE_ENABLED: 'true',
    MULTITABLE_ENABLE_WRITER_FENCE: 'true',
  }), [])
  assert.deepEqual(evaluateFlagRules({ MULTITABLE_RECOVERY_ARCHIVE_ENABLED: 'false' }), [])
})

// ── Combined ladder rung ───────────────────────────────────────────────────────────────────────────

test('positive control: a full valid L1->L3.5 ladder rung (exact activation values) has zero violations', () => {
  const flags = {
    MULTITABLE_TOMBSTONE_CAPTURE_ENABLED: 'true', // L1
    MULTITABLE_ENABLE_RECORD_UNDELETE_INBOUND: 'true', // L2
    MULTITABLE_ENABLE_SHEET_REVERT: 'true', // undelete rides on the revert master gate — both go together
    MULTITABLE_ENABLE_PIT_UNDELETE: 'true', // L3
    MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED: 'true', // L3.5 (D-2), capture already on above
    MULTITABLE_ENABLE_FIELD_RETYPE_REVERT: 'true',
    MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY: 'true',
    // retention and PIT_RESET both deliberately left OFF at this rung (L4/L5 are separate, independent decisions)
  }
  const violations = evaluateFlagRules(flags)
  assert.deepEqual(violations, [], `expected zero violations, got ${JSON.stringify(violations)}`)
})

test('positive control: retention-only rung (L4, no PIT_RESET) has zero violations', () => {
  const violations = evaluateFlagRules({
    MULTITABLE_TOMBSTONE_CAPTURE_ENABLED: 'true',
    MULTITABLE_META_REVISION_RETENTION_ENABLED: '1',
    MULTITABLE_META_REVISION_RETENTION_DAYS: '90',
  })
  assert.deepEqual(violations, [])
})

// ── undelete rides on the SHEET_REVERT master gate (#4261 follow-up: flag-contract parity) ──────────
test('undelete-without-revert-gate: PIT_UNDELETE on + SHEET_REVERT off fires the named violation (STOP)', () => {
  const ids = violationIds({ MULTITABLE_ENABLE_PIT_UNDELETE: 'true', MULTITABLE_ENABLE_SHEET_REVERT: 'false' })
  assert.ok(ids.includes('undelete-without-revert-gate'), `expected undelete-without-revert-gate, got ${ids.join(',')}`)
})

test('undelete-without-revert-gate: PIT_UNDELETE on + SHEET_REVERT UNSET also fires (unset is not activated)', () => {
  const ids = violationIds({ MULTITABLE_ENABLE_PIT_UNDELETE: 'true' })
  assert.ok(ids.includes('undelete-without-revert-gate'))
})

test('undelete positive control: PIT_UNDELETE on + SHEET_REVERT on does NOT fire (both gates → PASS)', () => {
  const ids = violationIds({ MULTITABLE_ENABLE_PIT_UNDELETE: 'true', MULTITABLE_ENABLE_SHEET_REVERT: 'true' })
  assert.ok(!ids.includes('undelete-without-revert-gate'), `unexpected violation: ${ids.join(',')}`)
})

test('undelete positive control: PIT_UNDELETE off never fires regardless of SHEET_REVERT', () => {
  assert.equal(
    violationIds({ MULTITABLE_ENABLE_PIT_UNDELETE: 'false', MULTITABLE_ENABLE_SHEET_REVERT: 'false' }).includes('undelete-without-revert-gate'),
    false,
  )
})

test('a rung that stacks every compatible retention conflict fires all four named violations', () => {
  const ids = violationIds({
    MULTITABLE_ENABLE_FIELD_RETYPE_REVERT_LOSSY: 'true',
    MULTITABLE_ENABLE_FIELD_RETYPE_REVERT: 'false',
    MULTITABLE_SIDE_DOOR_DELETE_TRASH_ENABLED: 'true',
    MULTITABLE_TOMBSTONE_CAPTURE_ENABLED: 'false',
    MULTITABLE_ENABLE_PIT_RESET: 'true',
    MULTITABLE_ENABLE_SHEET_REVERT: 'true',
    MULTITABLE_META_REVISION_RETENTION_ENABLED: '1',
    // SHEET_REVERT is on here to exercise its retention conflict. That makes the undelete-without-revert
    // violation mutually exclusive; it is covered by its own targeted test above.
  })
  assert.deepEqual(
    [...ids].sort(),
    ['lossy-without-base', 'pit-reset-intent-with-retention-on', 'sheet-revert-intent-with-retention-on', 'side-door-without-capture'].sort(),
  )
})

// ── Mutation-resistance: deleting a rule from the manifest must break these ───────────────────────

// ── field retype CONVERT (ADR docs/development/multitable-field-retype-first-batch-adr-20260926.md §5) ──────────
test('field retype convert: exact-literal activation, no dependsOn, conflicts with the legacy manage-schema switch', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT
  assert.ok(spec, 'MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT must be registered')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, ['MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA'])
  assert.equal(isActivated(spec, 'true'), true)
  for (const v of ['TRUE', ' true', 'true ', '1', 'yes']) assert.equal(isActivated(spec, v), false, v)
})

test('field-retype-convert-with-legacy-manage-schema: convert on + legacy switch on fires (STOP)', () => {
  const ids = violationIds({ MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT: 'true', MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA: 'true' })
  assert.ok(ids.includes('field-retype-convert-with-legacy-manage-schema'), `expected the conflict, got ${ids.join(',')}`)
})

test('field retype convert positive control: convert on alone (the read-only preview rung) has zero violations', () => {
  assert.deepEqual(evaluateFlagRules({ MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT: 'true' }), [])
  assert.deepEqual(evaluateFlagRules({ MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT: 'true', MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA: 'false' }), [])
  assert.deepEqual(evaluateFlagRules({ MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT: 'false', MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA: 'true' }), [])
})

test('mutation guard: every FlagSpec.rules[] entry is reachable by evaluateFlagRules on a targeted fixture', () => {
  // Enumerates rules directly from the manifest (not hardcoded ids) so a NEW rule added later is
  // automatically covered, and a DELETED rule shrinks the iteration (making this test vacuous for that
  // rule) which is caught by the explicit per-rule tests above still expecting the id.
  const allRuleIds = GLOBAL_HISTORY_FLAG_MANIFEST.flatMap((spec) => (spec.rules || []).map((r) => r.id))
  assert.deepEqual(
    [...allRuleIds].sort(),
    ['archive-without-exact-writer-fence', 'credential-chain-without-realtime-revalidation', 'field-retype-convert-with-legacy-manage-schema', 'lossy-without-base', 'multi-org-with-unscoped-login-or-bypass', 'multi-org-without-prerequisites', 'pit-reset-intent-with-retention-on', 'selected-dispatch-without-exact-sandbox-persist', 'selected-reductions-without-dispatch-capture', 'sheet-revert-intent-with-retention-on', 'side-door-without-capture', 'undelete-without-revert-gate'].sort(),
    'manifest rule set changed — update this test deliberately if a rule was intentionally added/removed',
  )
})

test('stock-prep project-sheets switch (ADR adr-stock-prep-project-sheets-20261008 S1, R-35): boolean, exact true, danger high, sourced from its exported predicate', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(
    spec.source,
    'plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs#stockPreparationProjectSheetsEnabled',
  )
  // The predicate the manifest names is the one the plugin reads, and it is the EXACT literal.
  assert.equal(isActivated(spec, 'true'), true)
  assert.equal(isActivated(spec, 'TRUE'), false)
  assert.equal(isActivated(spec, ' true'), false)
  assert.equal(isActivated(spec, '1'), false)
  assert.equal(isActivated(spec, undefined), false)
  // 人工补充行 B2: the host reads the same switch for the manual-row create routes and /context. Both readers spell the
  // exact-literal comparison against the same env name, and the purpose names the host reader.
  const plugin = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs'), 'utf8')
  assert.match(plugin, /PROJECT_SHEETS_ENABLED_ENV = 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED'/)
  assert.match(plugin, /env\[PROJECT_SHEETS_ENABLED_ENV\] === 'true'/)
  const host = readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/multitable/stock-preparation-manual-rows-gate.ts'), 'utf8')
  assert.match(host, /STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV = 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED'/)
  assert.match(host, /env\[STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV\] === 'true'/)
  assert.match(spec.purpose, /stock-preparation-manual-rows-gate\.ts#stockPrepProjectSheetsEnabledForManualRows/)
})

test('stock-prep project-sheet G1 grant role list (R-35): a list, danger high, sourced from its exported parser, not a dependsOn of the switch', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_STOCK_PREP_PROJECT_SHEET_GRANT_ROLE_IDS
  assert.ok(spec)
  assert.equal(spec.type, 'list')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.equal(
    spec.source,
    'plugins/plugin-integration-core/lib/stock-preparation-project-targets.cjs#resolveProjectSheetGrantRoleIds',
  )
})

test('destinations of overdue approval reminders: a list that counts like its reader, no dependsOn, the source reads this exact env name', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.APPROVAL_BREACH_DINGTALK_DESTINATIONS
  assert.ok(spec)
  assert.equal(spec.type, 'list')
  assert.equal(renderFlagValueForOperator(spec, 'a, b,a\nc'), 'set(count=3)')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  const reader = readFileSync(path.join(REPO_ROOT, spec.source.split('#')[0]), 'utf8')
  assert.ok(reader.includes("new Set((env.APPROVAL_BREACH_DINGTALK_DESTINATIONS ?? '').split(/[\\s,]+/).filter(Boolean))"))
})

// R-71 ⑦.5 cut-over reconciliation: its own default-OFF switch, danger high, exact literal only, independent of
// the send switch, every cited file real and the host reading exactly this env name.
test('INTEGRATION_YIDA_RECONCILE_READ_ENABLED manifest entry: exact true, danger high, independent of the send switch, sources exist', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_RECONCILE_READ_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.ok(spec.purpose.includes('Does not read, imply or require INTEGRATION_YIDA_OWNER_SEND_ENABLED'))
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ').map((entry) => entry.split('#')[0])) {
    assert.ok(readFileSync(path.join(root, cited), 'utf8').length > 0, cited)
  }
  const host = readFileSync(path.join(root, 'packages/core-backend/src/index.ts'), 'utf8')
  assert.ok(host.includes('readEnablement: () => process.env.INTEGRATION_YIDA_RECONCILE_READ_ENABLED,'))
  const runtime = readFileSync(path.join(root, 'packages/core-backend/src/integration/yida-reconciliation-runtime.ts'), 'utf8')
  assert.equal(runtime.includes('INTEGRATION_YIDA_OWNER_SEND_ENABLED'), false)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false)
})

test('YiDa unbound test-target list (design baseline v2.3 D20): a list, danger high, no dependsOn, every cited file real and naming the exact-list reader', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS
  assert.ok(spec)
  assert.equal(spec.type, 'list')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  // A list is never "activated": it cannot enter a dependsOn/conflicts rule by construction.
  assert.equal(isActivated(spec, 'true'), false)
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ').map((entry) => entry.split('#')[0])) {
    assert.ok(readFileSync(path.join(root, cited), 'utf8').length > 0, cited)
  }
  // The runtime reads this exact env name and the host index wires it; slot 1 stays the only implicit unbound target.
  const runtime = readFileSync(path.join(root, 'packages/core-backend/src/integration/yida-owner-runtime.ts'), 'utf8')
  assert.match(runtime, /readUnboundTestTargetRefs/)
  assert.match(readFileSync(path.join(root, 'packages/core-backend/src/index.ts'), 'utf8'), /process\.env\.INTEGRATION_YIDA_UNBOUND_TEST_TARGET_REFS/)
  assert.match(readFileSync(path.join(root, 'packages/core-backend/src/integration/yida-send-approval-service.ts'), 'utf8'),
    /if \(slot === 1 \|\| unboundTargets\.has\(targetRef\)\) return/)
})

test('YiDa sheet-source switch (design baseline v2.3 D17 b, R-88): boolean, exact true, danger high, no dependsOn, every cited file real, the host index reads this exact env name', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_YIDA_SHEET_SOURCE_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(isActivated(spec, 'true'), true)
  for (const near of ['TRUE', ' true', 'true ', '1', 'yes', '']) assert.equal(isActivated(spec, near), false, JSON.stringify(near))
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const cited of spec.source.split('; ').map((entry) => entry.split('#')[0])) {
    assert.ok(readFileSync(path.join(root, cited), 'utf8').length > 0, cited)
  }
  assert.match(readFileSync(path.join(root, 'packages/core-backend/src/index.ts'), 'utf8'),
    /readSheetSourceEnablement: \(\) => process\.env\.INTEGRATION_YIDA_SHEET_SOURCE_ENABLED,/)
  const runtime = readFileSync(path.join(root, 'packages/core-backend/src/integration/yida-owner-runtime.ts'), 'utf8')
  assert.match(runtime, /function sheetSourceOn\(\): boolean \{/)
  assert.match(runtime, /const on = flag === 'true'/)
})

test('stock-prep members page switch (ADR §11.4-11.6 S5b, R-39): boolean, exact true, danger high, sourced from the plugin predicate, same literal in the host port', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.STOCK_PREP_MEMBERS_PAGE_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'plugins/plugin-integration-core/lib/stock-preparation-members.cjs#stockPrepMembersPageEnabled')
  assert.equal(isActivated(spec, 'true'), true)
  assert.equal(isActivated(spec, 'TRUE'), false)
  assert.equal(isActivated(spec, ' true'), false)
  assert.equal(isActivated(spec, '1'), false)
  assert.equal(isActivated(spec, undefined), false)
  // Both readers spell the exact-literal comparison against the same env name.
  const plugin = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/stock-preparation-members.cjs'), 'utf8')
  assert.match(plugin, /STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV = 'STOCK_PREP_MEMBERS_PAGE_ENABLED'/)
  assert.match(plugin, /env\[STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV\] === 'true'/)
  const host = readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/services/stock-preparation-members.ts'), 'utf8')
  assert.match(host, /STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV = 'STOCK_PREP_MEMBERS_PAGE_ENABLED'/)
  assert.match(host, /env\[STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV\] === 'true'/)
  // Fix round 1 (S5b lock redesign): the switch-on record states what other sessions wait for, exactly,
  // and keeps the explicit owner-acceptance line — the overclaims it replaced may not come back.
  assert.doesNotMatch(spec.purpose, /user_roles writes for any other role are unaffected/)
  assert.doesNotMatch(spec.purpose, /every wait is bounded by a 5 s lock_timeout/)
  // Final review: "unaffected" overclaimed — such a write can still queue behind a blocked session or on the
  // pool, and the role-row waiters (same-role port writes, appointments, members' approval / FWB / record-link
  // sessions) and the pool they can fill are part of what the owner accepts.
  assert.doesNotMatch(spec.purpose, /authority rows is unaffected/)
  assert.match(spec.purpose, /a write that touches neither the role being written nor the grantor's own authority rows is not blocked directly by this write's locks \(it can still queue behind a blocked session or on the connection pool\)/)
  assert.match(spec.purpose, /other writes of this port on X \(each takes its connection first and then waits.*about 20 of them fill the default 20-connection pool/)
  assert.match(spec.purpose, /any session acting as a member of X that locks all of that user's roles FOR SHARE \(submitting an approval, an approval write-back \(FWB\) automation, writing a record link\)/)
  assert.match(spec.purpose, /a sheet-permission PUT\) is blocked indirectly/)
  assert.match(spec.purpose, /OWNER ACCEPTANCE REQUIRED: turning this switch ON is an owner decision that accepts these waits .*on other writes and appointments to the role being written, on approval submissions, FWB automations and record-link writes by its members .*and on the connection pool they can fill/)
  assert.doesNotMatch(host, /authority rows\s+\*\s+is unaffected/)
  assert.match(host, /is not blocked directly by this write's locks \(it can still queue behind a blocked session or on[\s*]+the connection pool/)
  assert.match(host, /an approval[\s*]+write-back \(FWB\) automation/)
  assert.match(spec.purpose, /revoking ANY of the grantor's own authority \(.*\) waits for the in-flight write with no bound from this port/)
  assert.match(spec.purpose, /the 5 s lock_timeout bounds only THIS port's own waits/)
  assert.match(spec.purpose, /uses more pool connections while its locks are held/)
  assert.match(spec.purpose, /OWNER ACCEPTANCE REQUIRED: turning this switch ON is an owner decision/)
  assert.doesNotMatch(host, /every other `user_roles` write/)
  assert.doesNotMatch(host, /no second pool connection (?:is taken )?while (?:the locks|they) are held/)
  assert.match(host, /WHAT OTHER SESSIONS SEE/)
  // Fix round 2 (N3 stated exactly): the row locks hold only EXISTING rows, so an insert-only downgrade
  // of the grantor waits on nothing and a sheet not reached yet may still be granted after it; a G1
  // call's pool-connection wait is not a lock wait. Both the switch-on record and the header say so,
  // and the old "cannot be revoked … nothing is granted after it" claims may not come back.
  assert.match(spec.purpose, /an insert-only downgrade of the grantor \(.*standard PUT.*member group holding a lower level.*\) waits on nothing, and a named sheet the add has not reached yet may still be granted after it/)
  assert.match(spec.purpose, /A G1 call waiting for a pool connection is not a lock wait and no lock_timeout bounds it: .*pool connect timeout \(10 s by default\) and ends in 500/)
  assert.match(host, /THE INSERT-ONLY DOWNGRADE IS NOT COVERED/)
  assert.match(host, /may STILL BE GRANTED AFTER IT/)
  assert.match(host, /A G1 CALL WAITING FOR A POOL CONNECTION IS[\s*]+NOT A LOCK WAIT/)
  assert.doesNotMatch(host, /cannot be revoked between the in-lock check and the G1 call/)
  assert.doesNotMatch(host, /lands \(nothing is granted after it\)/)
  assert.doesNotMatch(host, /so none of them can be revoked between the decision/)
  assert.doesNotMatch(host, /no revoke of the grantor's write can land/)
})

test('stock-prep pull-batch switch (批次标识 BI-1b, R-65): boolean, exact true, danger high, sourced from the plugin lanes reader; the host never reads it', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.STOCK_PREP_PULL_BATCH_ENABLED
  assert.ok(spec, 'STOCK_PREP_PULL_BATCH_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'the reader neither trims nor folds case')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'plugins/plugin-integration-core/lib/stock-preparation-pull-batch-lanes.cjs#stockPrepPullBatchEnabled')
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', 'True', ' true', 'true ', '1', 'yes']) {
    assert.equal(isActivated(spec, value), false, `${JSON.stringify(value)} must not activate`)
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${JSON.stringify(value)} is reported as a misconfigured truthy value`)
  }
  for (const value of [undefined, '', 'false']) assert.equal(isActivated(spec, value), false)
  // The reader spells the exact-literal comparison against the same env name (M-1B-5: a trim / case fold reds here).
  const plugin = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/stock-preparation-pull-batch-lanes.cjs'), 'utf8')
  assert.match(plugin, /STOCK_PREP_PULL_BATCH_ENABLED_ENV = 'STOCK_PREP_PULL_BATCH_ENABLED'/)
  assert.match(plugin, /env\[STOCK_PREP_PULL_BATCH_ENABLED_ENV\] === 'true'/)
  assert.doesNotMatch(plugin, /STOCK_PREP_PULL_BATCH_ENABLED_ENV\]\.(trim|toLowerCase)/)
  // Ruling C10: the host's band module (the 人工补充 stamp) never reads the switch.
  const host = readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/multitable/stock-preparation-pull-batch-band.ts'), 'utf8')
  assert.doesNotMatch(host, /STOCK_PREP_PULL_BATCH_ENABLED[^\n]*===/)
  // The off contract is stated in the record: zero ledger IO, no pullBatch key, the status read still answers.
  assert.match(spec.purpose, /OFF: zero ledger IO/)
  assert.match(spec.purpose, /no pull answer carries a pullBatch key/)
  assert.match(spec.purpose, /owner gate O-BI-7/)
  // BI-2 (R-65): the per-sheet install and the born-ready create leg ride the same switch.
  assert.match(spec.purpose, /per-sheet install/)
  assert.match(spec.purpose, /born ready/)
  assert.match(spec.purpose, /409 STOCK_PREP_PULL_BATCH_DISABLED before any IO/)
})

// Batch-refresh step 6d-2a (S6-6, register R-91; design §6.6, acceptance MF-01): the doubled-sheet repair switch.
test('stock-prep sheet-repair switch (batch-refresh step 6d-2a, R-91): boolean, exact true, default OFF, danger medium, sourced from the plugin repair library; the host never reads it', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED
  assert.ok(spec, 'MULTITABLE_STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'the reader neither trims nor folds case')
  assert.equal(spec.danger, 'medium')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.rules, undefined, 'no rule: the switch with the project-sheets switch off is inert, not illegal')
  assert.equal(spec.source, 'plugins/plugin-integration-core/lib/stock-preparation-sheet-repair.cjs#stockPrepSheetRepairWriteEnabled')
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', 'True', ' true', 'true ', '1', 'yes']) {
    assert.equal(isActivated(spec, value), false, `${JSON.stringify(value)} must not activate`)
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${JSON.stringify(value)} is reported as a misconfigured truthy value`)
  }
  for (const value of [undefined, '', 'false']) assert.equal(isActivated(spec, value), false)
  // The reader spells the exact-literal comparison against the same env name (a trim / case fold reds here).
  const plugin = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/stock-preparation-sheet-repair.cjs'), 'utf8')
  assert.match(plugin, /STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED_ENV = 'MULTITABLE_STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED'/)
  assert.match(plugin, /env\[STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED_ENV\] === 'true'/)
  assert.doesNotMatch(plugin, /STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED_ENV\]\.(trim|toLowerCase)/)
  // ONE reader in the plugin: every other runtime file reaches the switch through that function.
  const libDir = path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib')
  const readers = readdirSync(libDir).filter((name) => name.endsWith('.cjs') && /process\.env[^\n]*SHEET_REPAIR|SHEET_REPAIR_WRITE_ENABLED_ENV\]/.test(readFileSync(path.join(libDir, name), 'utf8')))
  assert.deepEqual(readers, ['stock-preparation-sheet-repair.cjs'], 'the repair library is the switch\'s one reader')
  const routes = readFileSync(path.join(libDir, 'http-routes.cjs'), 'utf8')
  assert.match(routes, /stockPreparationSheetRepair\.stockPrepSheetRepairWriteEnabled\(\)/, 'the routes read it per request through the library')
  // The host never reads it (grep exits 1 on "no match": that IS the expected answer; any other failure rethrows).
  let hostHits = ''
  try {
    hostHits = execFileSync(grep, ['-rlE', 'MULTITABLE_STOCK_PREP_SHEET_REPAIR', '--include=*.ts', path.join(REPO_ROOT, 'packages/core-backend/src')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } catch (error) {
    if (error.status !== 1) throw error
  }
  assert.equal(hostHits.trim(), '', 'no host source names the switch')
  // The off contract and the gates are stated in the record.
  assert.match(spec.purpose, /Default OFF; exact literal 'true' only/)
  assert.match(spec.purpose, /404 STOCK_PREP_SHEET_REPAIR_DISABLED after their gate and before any IO/)
  assert.match(spec.purpose, /preview, fills report and run list included/)
  // S6-5b (readiness v7): OFF keeps the repair ROUTES away from 108, but readiness and the enable's in-lease re-read read
  // the run table whatever the switch says — the record must say so, never the old "never read" sentence.
  assert.match(spec.purpose, /the repair routes never read or write migration 108's two tables/)
  assert.match(spec.purpose, /Pilot readiness v7 \(no_open_sheet_repair_run, S6-5b\) and the pilot enable's in-lease re-read READ integration_stock_prep_sheet_repair_run whatever this switch says/)
  assert.match(spec.purpose, /a run left open while the switch was on still refuses the enable after it is off, and without 108 readiness fails for every project/)
  assert.doesNotMatch(spec.purpose, /migration 108's two tables are never read or written, and no existing route, answer or readiness check changes/)
  assert.match(spec.purpose, /409 STOCK_PREP_SHEET_REPAIR_ALREADY_CONSUMED/)
  assert.match(spec.purpose, /409 STOCK_PREP_SHEET_REPAIR_INSTALL_IN_PROGRESS/)
  // Round 2 (coordinator rulings C-2 / C-3): the install gate does not depend on the pull-batch switch, and the
  // continuation writes no row.
  assert.match(spec.purpose, /whatever the pull-batch switch says/)
  assert.match(spec.purpose, /whose aborted install still holds its persisted plan or its settings lock, is refused/)
  assert.doesNotMatch(spec.purpose, /While the pull-batch switch is on/)
  assert.match(spec.purpose, /verify_and_close_run, which verifies every planned row against the run's own backup and writes NO row/)
  assert.match(spec.purpose, /owner gate ② per sheet/)
  assert.match(spec.purpose, /register R-91/)
  // Migration 108 is on disk exactly once.
  const plugin108 = readdirSync(path.join(REPO_ROOT, 'packages/core-backend/migrations')).filter((name) => /^108_/.test(name))
  assert.deepEqual(plugin108, ['108_create_integration_stock_prep_sheet_repair.sql'])
})

// Owner ruling 2026-11-11 (R-91, option A): the W4 tenant-claim door is registered (it gates access, default off) and is a
// pilot-enable precondition through readiness v6's tenant_claim_required — the readiness module never reads it itself.
test('stock-prep tenant-claim door (W4; owner ruling 2026-11-11, R-91 option A): boolean, trimmed case-folded true, danger high, ONE plugin reader, wired into pilot readiness v6', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED
  assert.ok(spec, 'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, true, 'the reader trims and folds case')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'plugins/plugin-integration-core/lib/http-routes.cjs#stockPreparationTenantClaimRequired')
  for (const value of ['true', 'TRUE', ' True ']) assert.equal(isActivated(spec, value), true, `${JSON.stringify(value)} activates`)
  for (const value of [undefined, '', 'false', '1', 'yes']) assert.equal(isActivated(spec, value), false, `${JSON.stringify(value)} does not activate`)
  // The ONE reader, spelled with the trim / case fold the manifest records; the env name appears in no other plugin lib.
  const routes = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/http-routes.cjs'), 'utf8')
  assert.match(routes, /function stockPreparationTenantClaimRequired\(\) \{\s*return String\(process\.env\.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED \?\? ''\)\.trim\(\)\.toLowerCase\(\) === 'true'/)
  assert.equal(routes.split('process.env.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED').length - 1, 1, 'exactly one env read')
  // Readiness v6: the route hands the reader's answer in; the readiness module never parses the env itself.
  assert.match(routes, /tenantClaimRequired: stockPreparationTenantClaimRequired\(\),/)
  const readiness = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/stock-preparation-pilot-readiness.cjs'), 'utf8')
  // Readiness v7 (S6-5b, R-91) inserted no_open_sheet_repair_run (with its comment line) between it and the D-22 marker,
  // which stays last.
  assert.match(readiness, /'tenant_claim_required',\s*(?:\/\/[^\n]*\n\s*)*'no_open_sheet_repair_run',\s*'continuation_support_version',\s*\]\)/)
  assert.match(readiness, /return deps\.tenantClaimRequired === true/)
  assert.doesNotMatch(readiness.replace(/\/\/[^\n]*/g, ''), /process\.env/)
  // The record states the ruling and the residual.
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /PILOT-ENABLE PRECONDITION/)
  assert.match(spec.purpose, /tenant_claim_required/)
  assert.match(spec.purpose, /gates the enable only/)
  assert.match(spec.purpose, /separate owner gate at install time/)
})

// Pre-pilot fix batch 8(f) (R-91): the pilot declarations' DEPLOY-FILE key. Not a boolean — it names a file — so it is
// registered as an enum-shaped value (isActivated() is false for it by construction) with the reader as its source.
test('stock-prep pilot declarations deploy-file key (pre-pilot fix batch 8(f), R-91): enum-shaped path key, danger medium, sourced from the host reader that names it', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH
  assert.ok(spec, 'INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH must be registered in the manifest')
  assert.equal(spec.type, 'enum')
  assert.equal(spec.danger, 'medium')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/plugin-runtime-config.ts#resolvePluginRuntimeConfig')
  for (const value of ['true', '/srv/pilot.json', '']) assert.equal(isActivated(spec, value), false, 'a path key is never a boolean switch')
  const host = readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/plugin-runtime-config.ts'), 'utf8')
  assert.match(host, /INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH'/)
  assert.match(host, /readDeployJsonObjectFile\(\s*env,\s*INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH_ENV,/)
  assert.match(host, /\.\.\.\(stockPreparationPilot !== undefined \? \{ stockPreparationPilot \} : \{\}\)/)
  // The plugin side of the contract: the key it reads and the exact literal it honours.
  const plugin = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/http-routes.cjs'), 'utf8')
  assert.match(plugin, /context\.config\.stockPreparationPilot/)
  const readiness = readFileSync(path.join(REPO_ROOT, 'plugins/plugin-integration-core/lib/stock-preparation-pilot-readiness.cjs'), 'utf8')
  assert.match(readiness, /const SPEC_READ_PLAN_SLOT_NOT_APPLICABLE = 'not_applicable'/)
  assert.match(readiness, /const CUSTOMER_PACK_NOT_APPLICABLE = 'not_applicable'/)
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /EXACT literal 'not_applicable'/)
  assert.match(spec.purpose, /enables nothing by itself/)
})

// ── Automation runtime flags (AGENTS.md: every env flag is registered; iPaaS follow-up 2026-11-03) ──
// Derived from READ SITES, not from name shape: every `env.AUTOMATION_*` read under packages/core-backend/src
// joins the population as soon as source reads it, so a new automation env read fails completeness until it
// is registered. AUTOMATION_CLASSB_OUTBOUND_ENABLED is excluded here only because #6715 registers it with its
// own family scan in globalHistoryFlagsInSource(); this scan therefore does not depend on merge order.
// The scheduler leader-lock pair is read in automation-service.ts as `process.env.<KEY>`; the read-site
// shape keeps ATTENDANCE_SCHEDULER_LEADER_LOCK_TTL_MS (attendance scheduler, not registered) out.
const AUTOMATION_FLAGS_REGISTERED_ELSEWHERE = new Set(['AUTOMATION_CLASSB_OUTBOUND_ENABLED'])

function automationFlagsInSource() {
  const reads = [
    ...grepFlagTokens('env[.]AUTOMATION_[A-Z_0-9]+'),
    ...grepFlagTokens('process[.]env[.]ENABLE_SCHEDULER_LEADER_LOCK[A-Z_0-9]*'),
    ...grepFlagTokens('process[.]env[.]SCHEDULER_LEADER_LOCK_[A-Z_0-9]+'),
  ].map((read) => read.replace(/^.*env\./, ''))
  return [...new Set(reads)].filter((key) => !AUTOMATION_FLAGS_REGISTERED_ELSEWHERE.has(key)).sort()
}

test('automation flags: the read-site scan finds every registered automation key (non-vacuous)', () => {
  assert.deepEqual(automationFlagsInSource(), [
    'AUTOMATION_CLASSA_CLAIM_ENABLED',
    'AUTOMATION_DURABLE_DELIVERY_ENABLED',
    'AUTOMATION_RULE_FAILURE_NOTIFY_ENABLED',
    'AUTOMATION_STEP_OUTPUTS_ENABLED',
    'AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED',
    'AUTOMATION_WEBHOOK_MAX_RETRIES',
    'AUTOMATION_WEBHOOK_TIMEOUT_MS',
    'ENABLE_SCHEDULER_LEADER_LOCK',
    'SCHEDULER_LEADER_LOCK_TTL_MS',
  ])
})

function readRepoSource(relative) {
  return readFileSync(path.join(REPO_ROOT, relative), 'utf8').replace(/\r\n/g, '\n')
}

function migrationOnDisk(pattern) {
  const onDisk = readdirSync(path.join(REPO_ROOT, 'packages/core-backend/src/db/migrations')).filter((name) => pattern.test(name))
  assert.equal(onDisk.length, 1, `${pattern} on disk exactly once`)
  return onDisk[0].replace(/\.ts$/, '')
}

test('AUTOMATION_DURABLE_DELIVERY_ENABLED: trim + lowercase true, danger high, predicate source, outbox migration on disk', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.AUTOMATION_DURABLE_DELIVERY_ENABLED
  assert.ok(spec, 'AUTOMATION_DURABLE_DELIVERY_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, true)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/multitable/automation-durable-delivery.ts#isDurableDeliveryEnabled')
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isDurableDeliveryEnabled\(/)
  assert.ok(module.includes("String(env.AUTOMATION_DURABLE_DELIVERY_ENABLED ?? '').trim().toLowerCase() === 'true'"), 'the reader trims and lowercases')
  assert.ok(spec.purpose.includes(migrationOnDisk(/^zzzz\d{14}_create_automation_outbox\.ts$/)), 'purpose names the outbox migration on disk')
  for (const value of ['true', 'TRUE', ' true ', 'True']) assert.equal(isActivated(spec, value), true, value)
  for (const value of [undefined, '', 'false', '1', 'yes', 'on']) assert.equal(isActivated(spec, value), false, String(value))
})

test('AUTOMATION_CLASSA_CLAIM_ENABLED: exact true, danger high, predicate source, claim-table migration on disk', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.AUTOMATION_CLASSA_CLAIM_ENABLED
  assert.ok(spec, 'AUTOMATION_CLASSA_CLAIM_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/multitable/automation-execution-ledger.ts#isClassAExecutionClaimEnabled')
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isClassAExecutionClaimEnabled\(/)
  assert.ok(module.includes("env.AUTOMATION_CLASSA_CLAIM_ENABLED === 'true'"), 'the reader compares the exact literal')
  assert.ok(spec.purpose.includes(migrationOnDisk(/^zzzz\d{14}_create_automation_action_applied\.ts$/)), 'purpose names the claim-table migration on disk')
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'TRUE', ' true', 'true ', '1', 'yes']) assert.equal(isActivated(spec, value), false, String(value))
})

test('automation failure notices are independent and require exact true', () => {
  const key = 'AUTOMATION_RULE_FAILURE_NOTIFY_ENABLED'
  const flag = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.equal(flag.type, 'boolean')
  assert.equal(flag.danger, 'medium')
  assert.deepEqual(flag.dependsOn, [])
  assert.deepEqual(flag.conflictsWith, [])
  assert.equal(flag.source, 'packages/core-backend/src/multitable/automation-service.ts#notifyRuleFailure')
  assert.equal(isActivated(flag, 'true'), true)
  for (const value of [undefined, '', 'false', '1', 'TRUE', ' true', 'true ']) assert.equal(isActivated(flag, value), false, String(value))
  assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${key}=false\\n`))
})

test('AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED: exact true, danger low, single predicate, no coupling to any other flag', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED
  assert.ok(spec, 'AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'low')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/integration/automation-synthetic-preview.ts#isSyntheticIntegrationPreviewEnabled')
  const module = readRepoSource(spec.source.split('#')[0])
  const reader = /\nexport function isSyntheticIntegrationPreviewEnabled\([^)]*\): boolean \{\n([\s\S]*?)\n\}\n/.exec(module)
  assert.ok(reader, 'the predicate is found')
  assert.equal(reader[1].trim(), "return env.AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED === 'true'", 'exact literal, its own key only')
  // The host wires the runtime through this predicate only; no other flag is read on that line.
  const service = readRepoSource('packages/core-backend/src/multitable/automation-service.ts')
  const wiring = service.split('\n').filter((line) => line.includes('readEnablement:') && line.includes('SyntheticIntegrationPreview'))
  assert.deepEqual(wiring, ["    readEnablement: () => (isSyntheticIntegrationPreviewEnabled() ? 'true' : 'false'),"])
  // No other module reads the key, and no reader matches it by prefix.
  const reads = grepFlagTokens('AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED')
  assert.ok(reads.length >= 1)
  const code = module.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert.equal(/startsWith\(|AUTOMATION_\[|RegExp\(|\/\^AUTOMATION_/.test(code), false, 'no prefix-based flag matching in the preview runtime')
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'TRUE', ' true', 'true ', '1', 'yes']) assert.equal(isActivated(spec, value), false, String(value))
  // .env.example documents it as OFF.
  assert.match(readRepoSource('.env.example'), /\n# AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED=false\n/)
})

// ── R-69 1b-ii: the four run_integration_job switches (ADR adr-automation-pipeline-bridge-20261103 §7) ────────────
// grepFlagTokens throws on a zero-match grep; for a NEGATIVE read-site claim that is the answer we want.
function hasReadSite(pattern, options) {
  try {
    return grepFlagTokens(pattern, options).length > 0
  } catch (error) {
    if (error.cause?.status !== 1) throw error
    return false
  }
}
const RUN_INTEGRATION_JOB_MODULE = 'packages/core-backend/src/multitable/automation-run-integration-job.ts'

test('INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED: exact true, danger high, predicate source, save + trigger read points, both migrations on disk, .env.example OFF', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED
  assert.ok(spec, 'INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, `${RUN_INTEGRATION_JOB_MODULE}#isIntegrationAutomationRunActionEnabled`)
  const module = readRepoSource(RUN_INTEGRATION_JOB_MODULE)
  const reader = /\nexport function isIntegrationAutomationRunActionEnabled\([^)]*\): boolean \{\n([\s\S]*?)\n\}\n/.exec(module)
  assert.ok(reader, 'the predicate is found')
  assert.equal(reader[1].trim(), "return env.INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED === 'true'", 'exact literal, its own key only')
  // The two read points: the save gate (403 RUN_ACTION_DISABLED) and the executor on every trigger (skipped action_disabled).
  const service = readRepoSource('packages/core-backend/src/multitable/automation-service.ts')
  assert.ok(service.includes("if (!isIntegrationAutomationRunActionEnabled()) {"), 'save gate reads the predicate')
  assert.ok(service.includes("'RUN_ACTION_DISABLED',"), 'save gate refuses with RUN_ACTION_DISABLED')
  const executor = readRepoSource('packages/core-backend/src/multitable/automation-executor.ts')
  assert.ok(
    executor.includes("if (!isIntegrationAutomationRunActionEnabled()) return this.runIntegrationJobStep('skipped', 'skipped', 'action_disabled')"),
    'the executor reads the predicate on every trigger and records skipped(action_disabled)',
  )
  // No other module reads the key, and no reader matches it by prefix.
  const code = module.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert.equal(/startsWith\(|INTEGRATION_AUTOMATION_RUN_\[|RegExp\(|\/\^INTEGRATION_AUTOMATION/.test(code), false, 'no prefix-based flag matching')
  assert.equal(hasReadSite('env[.]INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED'), true)
  // The purpose names the two migrations the ON path depends on, as they are on disk.
  for (const pattern of [/^zzzz\d{14}_create_automation_job_leases\.ts$/, /^zzzz\d{14}_add_run_integration_job_automation_action\.ts$/]) {
    const onDisk = migrationOnDisk(pattern)
    assert.ok(spec.purpose.includes(onDisk.slice(0, 'zzzz00000000000000'.length)), `purpose names ${onDisk}`)
  }
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false, String(value))
  assert.match(readRepoSource('.env.example'), /\n# INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED=false\n/)
})

// R-69 1c: Bridge 2's switch is READ now, at exactly the three points the ADR names (§7): the action layer before
// it emits, core on receipt (publish + dispatch), and the plugin before it publishes.
const RUN_EVENTS_MODULE = 'packages/core-backend/src/core/integration-run-events.ts'
test('INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED: exact true, danger high, plugin read points registered, .env.example OFF', async () => {
  const { createRequire } = await import('node:module')
  const key = 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec, `${key} must be registered in the manifest`)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.match(spec.purpose, /Default OFF/)
  assert.equal(spec.source, 'plugins/plugin-integration-core/lib/connection-call-admission.cjs#isCallConnectionEnabled')
  assert.deepEqual(grepPluginFlagTokens('INTEGRATION_AUTOMATION_CALL_[A-Z_0-9]+_ENABLED'), [key], 'no unregistered member of the family')
  assert.ok(globalHistoryFlagsInSource().includes(key), 'the completeness scan covers the plugin read point')
  const { isCallConnectionEnabled } = createRequire(import.meta.url)('../../plugins/plugin-integration-core/lib/connection-call-admission.cjs')
  for (const value of ['true', undefined, '', 'false', '1', 'TRUE', ' true', 'true ', 'yes']) {
    assert.equal(isCallConnectionEnabled({ [key]: value }), value === 'true', `reader: ${JSON.stringify(value)}`)
    assert.equal(isActivated(spec, value), value === 'true', `manifest: ${JSON.stringify(value)}`)
  }
  const service = readRepoSource('plugins/plugin-integration-core/lib/connection-call-service.cjs')
  assert.match(service, /if \(!isCallConnectionEnabled\(env\)\) return settle\('action_disabled'\)/)
  assert.match(readRepoSource('.env.example'), /\n# INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED=false\n/)
})

test('large SQL reads are enabled by the exact literal in core only', () => {
  const key = 'INTEGRATION_AUTOMATION_LARGE_READS_ENABLED'
  const flag = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.equal(flag.danger, 'high')
  assert.equal(flag.source, `${CALL_CONNECTION_MODULE}#isLargeReadEnabled`)
  assert.ok(readRepoSource(CALL_CONNECTION_MODULE).includes(`return env.${key} === 'true'`))
  assert.equal(grepPluginFlagTokens('INTEGRATION_AUTOMATION_[A-Z_0-9]+_ENABLED').includes(key), false)
  for (const value of ['true', undefined, '', 'false', '1', 'TRUE', ' true', 'true ']) {
    assert.equal(isActivated(flag, value), value === 'true')
  }
  assert.match(readRepoSource('.env.example'), /\n# INTEGRATION_AUTOMATION_LARGE_READS_ENABLED=false\n/)
})

test('row write-back: one exact-literal reader, read at save, at the preview and at the confirmation', () => {
  const key = 'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED'
  const flag = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.equal(flag.danger, 'high')
  assert.equal(flag.source, `${CALL_CONNECTION_MODULE}#isRowWriteBackEnabled`)
  for (const value of ['TRUE', ' true', '1', '', undefined]) assert.equal(isActivated(flag, value), false, String(value))
  assert.ok(readRepoSource(CALL_CONNECTION_MODULE).includes(`return env.${key} === 'true'`))
  assert.ok(readRepoSource('packages/core-backend/src/multitable/automation-call-connection-save.ts').includes('!isRowWriteBackEnabled()'))
  assert.ok(readRepoSource('packages/core-backend/src/integration/automation-steps-preview.ts').includes('isRowWriteBackEnabled()'))
  assert.ok(readRepoSource('packages/core-backend/src/routes/automation.ts').includes('!isRowWriteBackEnabled()'))
  assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${key}=false\\n`))
})

test('row fill is high risk, off by default and enabled only by the exact literal', () => {
  const key = 'INTEGRATION_AUTOMATION_ROW_FILL_ENABLED'
  const flag = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.equal(flag.danger, 'high')
  assert.equal(flag.source, `${CALL_CONNECTION_MODULE}#isRowFillEnabled`)
  assert.equal(isActivated(flag, 'true'), true)
  for (const value of [undefined, '', 'false', '1', 'TRUE', ' true', 'true ']) assert.equal(isActivated(flag, value), false, String(value))
  assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${key}=false\\n`))
})

test('branch conditions on a step result: one exact-literal reader, read at save and when the branch is decided', () => {
  const key = 'INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED'
  const home = 'packages/core-backend/src/multitable/automation-step-condition-values.ts'
  const flag = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.equal(flag.source, `${home}#isStepConditionsEnabled`)
  for (const value of ['TRUE', ' true', '1', '', undefined]) assert.equal(isActivated(flag, value), false, String(value))
  const module = readRepoSource(home)
  assert.ok(module.includes(`return env.${key} === 'true'`))
  assert.ok(module.includes('if (!isStepConditionsEnabled()) throw'))
  assert.ok(readRepoSource('packages/core-backend/src/multitable/automation-call-connection-save.ts').includes('!isStepConditionsEnabled()'))
  assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${key}=false\\n`))
})

test('reads and conversions in condition branches require the exact literal at save and at run time', () => {
  const key = 'INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED'
  const flag = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.equal(flag.source, `${CALL_CONNECTION_MODULE}#isBranchStepsEnabled`)
  for (const value of ['TRUE', ' true', 'true ', '1', '', undefined]) assert.equal(isActivated(flag, value), false, String(value))
  assert.equal(isActivated(flag, 'true'), true)
  assert.ok(readRepoSource(CALL_CONNECTION_MODULE).includes(`return env.${key} === 'true'`))
  for (const phase of ['save', 'run']) {
    assert.ok(readRepoSource(`packages/core-backend/src/multitable/automation-call-connection-${phase}.ts`).includes('!isBranchStepsEnabled()'))
  }
  assert.ok(readRepoSource('packages/core-backend/src/integration/automation-steps-preview.ts').includes('!isBranchStepsEnabled()'))
  assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${key}=false\\n`))
})

test('continue after a failed step: one exact-literal reader, read at save and at every failed step', () => {
  const key = 'INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED'
  const flag = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.equal(flag.source, `${CALL_CONNECTION_MODULE}#isStepOnErrorEnabled`)
  for (const value of ['TRUE', ' true', '1', '', undefined]) assert.equal(isActivated(flag, value), false, String(value))
  const module = readRepoSource(CALL_CONNECTION_MODULE)
  assert.ok(module.includes(`return env.${key} === 'true'`))
  assert.ok(module.includes('&& isStepOnErrorEnabled()'))
  assert.ok(readRepoSource('packages/core-backend/src/multitable/automation-call-connection-save.ts').includes('!isStepOnErrorEnabled()'))
  assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${key}=false\\n`))
})

test('INTEGRATION_CONNECTION_SHARING_ENABLED: exact true, danger high, plugin reader registered, .env.example OFF', async () => {
  const { createRequire } = await import('node:module')
  const key = 'INTEGRATION_CONNECTION_SHARING_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec, `${key} must be registered in the manifest`)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.match(spec.purpose, /Default OFF/)
  assert.equal(spec.source, 'plugins/plugin-integration-core/lib/connection-share-store.cjs#isConnectionSharingEnabled')
  assert.deepEqual(grepPluginFlagTokens('INTEGRATION_CONNECTION_[A-Z_0-9]+_ENABLED'), [key], 'no unregistered member of the family')
  assert.ok(globalHistoryFlagsInSource().includes(key), 'the completeness scan covers the plugin read point')
  const { isConnectionSharingEnabled } = createRequire(import.meta.url)('../../plugins/plugin-integration-core/lib/connection-share-store.cjs')
  for (const value of ['true', undefined, '', 'false', '1', 'TRUE', ' true', 'true ', 'yes']) {
    assert.equal(isConnectionSharingEnabled({ [key]: value }), value === 'true', `reader: ${JSON.stringify(value)}`)
    assert.equal(isActivated(spec, value), value === 'true', `manifest: ${JSON.stringify(value)}`)
  }
  assert.equal(isConnectionSharingEnabled({ [key]: true }), false)
  assert.match(readRepoSource('.env.example'), /\n# INTEGRATION_CONNECTION_SHARING_ENABLED=false\n/)
})

const CALL_CONNECTION_MODULE = 'packages/core-backend/src/multitable/automation-call-connection.ts'
test('call_connection: core reads switches 1 and 3 as exact literals at save and on every run, and nothing reads the write switch', () => {
  const module = readRepoSource(CALL_CONNECTION_MODULE)
  const readers = {
    INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED: 'isCallConnectionActionEnabled',
    INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED: 'isCallConnectionScheduleEnabled',
    AUTOMATION_STEP_OUTPUTS_ENABLED: 'isAutomationStepOutputsEnabled',
  }
  const gate = readRepoSource('packages/core-backend/src/multitable/automation-call-connection-save.ts')
  const run = readRepoSource('packages/core-backend/src/multitable/automation-call-connection-run.ts')
  for (const [key, name] of Object.entries(readers)) {
    const reader = new RegExp(`\\nexport function ${name}\\([^)]*\\): boolean \\{\\n([\\s\\S]*?)\\n\\}\\n`).exec(module)
    assert.ok(reader, `${name} is found`)
    assert.equal(reader[1].trim(), `return env.${key} === 'true'`, 'exact literal, its own key only')
    assert.ok(gate.includes(`!${name}()`), `the save gate reads ${name}`)
    assert.ok(run.includes(`!${name}()`), `every run reads ${name}`)
    assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${key}=false\\n`))
  }
  const schedule = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED
  assert.equal(schedule.danger, 'high')
  assert.equal(schedule.source, `${CALL_CONNECTION_MODULE}#isCallConnectionScheduleEnabled`)
  for (const value of ['TRUE', ' true', '1', '', undefined]) assert.equal(isActivated(schedule, value), false, String(value))
  const outputs = GLOBAL_HISTORY_FLAG_BY_KEY.AUTOMATION_STEP_OUTPUTS_ENABLED
  assert.equal(outputs.danger, 'medium')
  assert.equal(outputs.source, `${CALL_CONNECTION_MODULE}#isAutomationStepOutputsEnabled`)
  for (const value of ['TRUE', ' true', '1', '', undefined]) assert.equal(isActivated(outputs, value), false, String(value))

  const write = 'INTEGRATION_AUTOMATION_CALL_CONNECTION_WRITE_ENABLED'
  assert.equal(GLOBAL_HISTORY_FLAG_BY_KEY[write].danger, 'high')
  assert.match(GLOBAL_HISTORY_FLAG_BY_KEY[write].purpose, /REGISTERED, NOT READ/)
  assert.equal(GLOBAL_HISTORY_FLAG_BY_KEY[write].source, `${CALL_CONNECTION_MODULE}#CALL_CONNECTION_FLAGS_NOT_READ`)
  assert.equal(hasReadSite(`env[.]${write}`), false, 'nothing reads the write switch')
  assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${write}=false\\n`))

  const migration = migrationOnDisk(/^zzzz\d{14}_add_call_connection_automation_action\.ts$/)
  assert.ok(GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED.purpose.includes(migration.slice(0, 18)))
})

const PLUGIN_RUN_EVENTS_MODULE = 'plugins/plugin-integration-core/lib/integration-run-events.cjs'
test('INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED: exact true, danger medium, predicate source, the three read points (action layer, core receipt, plugin publish), .env.example OFF', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED
  assert.ok(spec, 'INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'medium')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, `${RUN_EVENTS_MODULE}#isIntegrationAutomationRunEventEnabled`)
  const module = readRepoSource(RUN_EVENTS_MODULE)
  const reader = /\nexport function isIntegrationAutomationRunEventEnabled\([^)]*\): boolean \{\n([\s\S]*?)\n\}\n/.exec(module)
  assert.ok(reader, 'the core predicate is found')
  assert.equal(reader[1].trim(), "return env.INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED === 'true'", 'exact literal, its own key only')
  // core on receipt: the publish port reads the predicate before anything else.
  assert.ok(module.includes("if (!isIntegrationAutomationRunEventEnabled(env)) return { published: false, code: 'EVENT_DISABLED' }"), 'publish reads the predicate first')
  // core dispatch reads it again (the switch may have been turned off since publish).
  const service = readRepoSource('packages/core-backend/src/multitable/automation-service.ts')
  assert.ok(service.includes('if (!isIntegrationAutomationRunEventEnabled(env)) return'), 'dispatch re-reads the predicate')
  // the action layer reads it before it builds any summary.
  const executor = readRepoSource('packages/core-backend/src/multitable/automation-executor.ts')
  assert.ok(executor.includes('if (!isIntegrationAutomationRunEventEnabled()) return'), 'the executor reads the predicate before it emits')
  // the plugin reads the exact literal before it publishes.
  const plugin = readRepoSource(PLUGIN_RUN_EVENTS_MODULE)
  const pluginReader = /\nfunction isRunEventPublishEnabled\([^)]*\) \{\n([\s\S]*?)\n\}\n/.exec(plugin)
  assert.ok(pluginReader, 'the plugin predicate is found')
  assert.equal(pluginReader[1].trim(), "return env.INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED === 'true'", 'plugin: exact literal, its own key only')
  assert.ok(plugin.includes('if (!port || !isRunEventPublishEnabled(env)) return null'), 'the plugin reads the predicate before it builds the summary')
  // No prefix matching anywhere a reader lives.
  for (const source of [module, plugin]) {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    assert.equal(/startsWith\(|INTEGRATION_AUTOMATION_RUN_\[|RegExp\(|\/\^INTEGRATION_AUTOMATION/.test(code), false, 'no prefix-based flag matching')
  }
  assert.equal(hasReadSite('env[.]INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED'), true)
  assert.equal(hasReadSite('env[.]INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED', { file: PLUGIN_RUN_EVENTS_MODULE }), true)
  // The purpose names the trigger CHECK migration as it is on disk.
  const onDisk = migrationOnDisk(/^zzzz\d{14}_add_integration_run_finished_trigger_type\.ts$/)
  assert.ok(spec.purpose.includes(onDisk.slice(0, 'zzzz00000000000000'.length)), `purpose names ${onDisk}`)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false, String(value))
  assert.match(readRepoSource('.env.example'), /\n# INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED=false\n/)
})

test('INTEGRATION_AUTOMATION_RUN_{APPLY,PIPELINE_WRITE}_ENABLED: registered, exact true, default OFF, and NOT READ anywhere in 1b-ii / 1c (the refusals they would gate are flag-independent)', () => {
  const module = readRepoSource(RUN_INTEGRATION_JOB_MODULE)
  assert.equal(module.includes("'INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED',"), false, 'the EVENT switch left the NOT-READ list (1c reads it)')
  for (const [key, danger] of [
    ['INTEGRATION_AUTOMATION_RUN_APPLY_ENABLED', 'high'],
    ['INTEGRATION_AUTOMATION_RUN_PIPELINE_WRITE_ENABLED', 'high'],
  ]) {
    const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
    assert.ok(spec, `${key} must be registered in the manifest`)
    assert.equal(spec.type, 'boolean', key)
    assert.equal(spec.activationValue, 'true', key)
    assert.equal(spec.caseInsensitive, undefined, key)
    assert.equal(spec.danger, danger, key)
    assert.deepEqual(spec.dependsOn, [], key)
    assert.deepEqual(spec.conflictsWith, [], key)
    assert.equal(spec.source, `${RUN_INTEGRATION_JOB_MODULE}#INTEGRATION_AUTOMATION_RUN_FLAGS_NOT_READ_IN_1B_II`, key)
    assert.ok(spec.purpose.includes('NOT READ in 1b-ii'), `${key} purpose says it is not read`)
    assert.ok(module.includes(`'${key}',`), `${key} is listed in INTEGRATION_AUTOMATION_RUN_FLAGS_NOT_READ_IN_1B_II`)
    assert.equal(hasReadSite(`env[.]${key}`), false, `${key} must have no read site under packages/core-backend/src`)
    assert.equal(hasReadSite(`env[.]${key}`, { file: 'plugins/plugin-integration-core/index.cjs' }), false, `${key} must have no read site in the plugin entry`)
    assert.equal(hasReadSite(`env[.]${key}`, { file: 'plugins/plugin-integration-core/lib/integration-run-port.cjs' }), false, `${key} must have no read site in the plugin port`)
    assert.equal(isActivated(spec, 'true'), true, key)
    for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false, `${key} ${String(value)}`)
    assert.match(readRepoSource('.env.example'), new RegExp(`\\n# ${key}=false\\n`), `${key} documented OFF in .env.example`)
  }
  // The two refusals these switches would one day relax are flag-independent today (ADR §3.1: an early flip
  // must never create a saveable-but-unimplemented rule).
  assert.ok(module.includes("'apply_when_ready' is not accepted"), 'apply_when_ready refused at save, no switch read')
  assert.ok(module.includes("'pipeline' is not deliverable in this slice"), 'pipeline kind refused at save, no switch read')
})

test('automation webhook knobs: numeric, defaults and bounds match the executor parsers', () => {
  const executor = readRepoSource('packages/core-backend/src/multitable/automation-executor.ts')
  assert.match(executor, /\nconst DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000\n/)
  assert.match(executor, /\nconst DEFAULT_MAX_WEBHOOK_RETRIES = 2\n/)
  const timeout = /\nfunction webhookTimeoutMs\(\): number \{\n([\s\S]*?)\n\}\n/.exec(executor)
  assert.ok(timeout, 'webhookTimeoutMs reader found')
  assert.ok(timeout[1].includes('process.env.AUTOMATION_WEBHOOK_TIMEOUT_MS'))
  assert.ok(timeout[1].includes('Number.parseInt(raw, 10)'))
  assert.ok(timeout[1].includes('Math.min(Math.max(parsed, 1_000), 30_000)'))
  const retries = /\nfunction maxWebhookRetries\(\): number \{\n([\s\S]*?)\n\}\n/.exec(executor)
  assert.ok(retries, 'maxWebhookRetries reader found')
  assert.ok(retries[1].includes('process.env.AUTOMATION_WEBHOOK_MAX_RETRIES'))
  assert.ok(retries[1].includes('Number.parseInt(raw, 10)'))
  assert.ok(retries[1].includes('parsed < 0) return DEFAULT_MAX_WEBHOOK_RETRIES'))
  assert.ok(retries[1].includes('Math.min(parsed, 5)'))
  const timeoutSpec = GLOBAL_HISTORY_FLAG_BY_KEY.AUTOMATION_WEBHOOK_TIMEOUT_MS
  assert.ok(timeoutSpec, 'AUTOMATION_WEBHOOK_TIMEOUT_MS must be registered in the manifest')
  assert.equal(timeoutSpec.type, 'numeric')
  assert.equal(timeoutSpec.source, 'packages/core-backend/src/multitable/automation-executor.ts#webhookTimeoutMs')
  assert.match(timeoutSpec.activationValue, /default 5000; clamped to \[1000, 30000\]/)
  const retrySpec = GLOBAL_HISTORY_FLAG_BY_KEY.AUTOMATION_WEBHOOK_MAX_RETRIES
  assert.ok(retrySpec, 'AUTOMATION_WEBHOOK_MAX_RETRIES must be registered in the manifest')
  assert.equal(retrySpec.type, 'numeric')
  assert.equal(retrySpec.source, 'packages/core-backend/src/multitable/automation-executor.ts#maxWebhookRetries')
  assert.match(retrySpec.activationValue, /default 2; capped at 5/)
  for (const spec of [timeoutSpec, retrySpec]) {
    assert.deepEqual(spec.dependsOn, [])
    assert.equal(isActivated(spec, '5000'), false)
    assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  }
})

test('automation scheduler leader lock: exact true switch plus a numeric TTL that depends on it', () => {
  const service = readRepoSource('packages/core-backend/src/multitable/automation-service.ts')
  assert.match(service, /export async function resolveAutomationSchedulerLeaderOptions\(/)
  assert.ok(service.includes("if (process.env.ENABLE_SCHEDULER_LEADER_LOCK !== 'true') return null"), 'the switch compares the exact literal')
  assert.ok(service.includes('const ttlMs = Number(process.env.SCHEDULER_LEADER_LOCK_TTL_MS) > 0'), 'the TTL uses Number(raw) > 0')
  assert.match(service, /\n {4}: 30_000\n/)
  const lock = GLOBAL_HISTORY_FLAG_BY_KEY.ENABLE_SCHEDULER_LEADER_LOCK
  assert.ok(lock, 'ENABLE_SCHEDULER_LEADER_LOCK must be registered in the manifest')
  assert.equal(lock.type, 'boolean')
  assert.equal(lock.activationValue, 'true')
  assert.equal(lock.caseInsensitive, undefined)
  assert.equal(lock.source, 'packages/core-backend/src/multitable/automation-service.ts#resolveAutomationSchedulerLeaderOptions')
  assert.equal(isActivated(lock, 'true'), true)
  for (const value of [undefined, '', 'TRUE', ' true', '1']) assert.equal(isActivated(lock, value), false, String(value))
  const ttl = GLOBAL_HISTORY_FLAG_BY_KEY.SCHEDULER_LEADER_LOCK_TTL_MS
  assert.ok(ttl, 'SCHEDULER_LEADER_LOCK_TTL_MS must be registered in the manifest')
  assert.equal(ttl.type, 'numeric')
  assert.deepEqual(ttl.dependsOn, ['ENABLE_SCHEDULER_LEADER_LOCK'])
  assert.equal(ttl.source, lock.source)
  assert.match(ttl.activationValue, /default 30000/)
  assert.equal(isActivated(ttl, '30000'), false)
})

// ── DingTalk integration-scoped work-notification credentials (AGENTS.md: every env flag is registered) ──
// Derived from READ SITES, not from name shape alone: every `DINGTALK_INTEGRATION_SCOPED_*_ENABLED` token
// under packages/core-backend/src joins the population as soon as source reads it, so a sibling switch
// added to this family later fails completeness until it is registered. The family prefix is chosen so it
// is not a substring of any other registered key (TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED
// would be caught by a DINGTALK_WORK_NOTIFICATION_ prefix; this one is not).
function dingtalkIntegrationScopedFlagsInSource() {
  return grepFlagTokens('DINGTALK_INTEGRATION_SCOPED_[A-Z_0-9]+')
    .filter((t) => t.endsWith('_ENABLED'))
    .sort()
}

test('DingTalk OpenID review defaults off and requires exact true at the runtime reader', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.DINGTALK_OPENID_REVIEW_ENABLED
  assert.equal(spec.danger, 'high')
  assert.equal(spec.source, 'packages/core-backend/src/auth/dingtalk-openid-review.ts#openIdReviewEnabled')
  assert.ok(readRepoSource(spec.source.split('#')[0]).includes("return process.env.DINGTALK_OPENID_REVIEW_ENABLED === 'true'"))
  for (const raw of [undefined, '', 'false', 'TRUE', '1', ' true', 'true ', 'true']) {
    assert.equal(isActivated(spec, raw), raw === 'true')
  }
})

test('DingTalk integration-scoped credentials: the read-site scan finds the registered key (non-vacuous)', () => {
  assert.deepEqual(dingtalkIntegrationScopedFlagsInSource(), ['DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED'])
})

test('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED: exact true (no case folding), danger high, independent, predicate source compares the literal', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED
  assert.ok(spec, 'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'byte-exact family: the reader neither trims nor lowercases')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(
    spec.source,
    'packages/core-backend/src/integrations/dingtalk/integration-scoped-credentials-flag.ts#isDingTalkIntegrationScopedCredentialsEnabled',
  )
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isDingTalkIntegrationScopedCredentialsEnabled\(/)
  assert.ok(
    module.includes("env.DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED === 'true'"),
    'the reader compares the exact literal (no trim, no lowercase)',
  )
  assert.doesNotMatch(module, /toLowerCase\(\)|\.trim\(\)/, 'the reader must not fold case or trim')
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /byte-identical/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on']) {
    assert.equal(isActivated(spec, value), false, String(value))
  }
  for (const value of ['TRUE', '1', 'yes', 'on']) {
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${value} looks on but is not the exact literal`)
  }
  assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  assert.equal(isMisconfiguredTruthy(spec, ''), false)
})

// ── Directory integration capabilities (AGENTS.md: every env flag is registered) ──
// Derived from READ SITES: every `DIRECTORY_INTEGRATION_CAPABILITIES_*_ENABLED` token under
// packages/core-backend/src joins the population as soon as source reads it, so a sibling switch added
// to this family later fails completeness until it is registered.
function directoryIntegrationCapabilitiesFlagsInSource() {
  return grepFlagTokens('DIRECTORY_INTEGRATION_CAPABILITIES_[A-Z_0-9]+')
    .filter((t) => t.endsWith('_ENABLED'))
    .sort()
}

test('directory integration capabilities: the read-site scan finds the registered key (non-vacuous)', () => {
  assert.deepEqual(directoryIntegrationCapabilitiesFlagsInSource(), ['DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'])
})

test('directory integration capabilities: a key absent from the manifest is reported by the completeness comparison', () => {
  const manifestKeys = new Set(GLOBAL_HISTORY_FLAG_KEYS.filter((key) => key !== 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'))
  const missing = directoryIntegrationCapabilitiesFlagsInSource().filter((flag) => !manifestKeys.has(flag))
  assert.deepEqual(missing, ['DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'])
})

test('DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED: exact true (no case folding), danger low, independent, predicate source compares the literal', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED
  assert.ok(spec, 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'byte-exact family: the reader neither trims nor lowercases')
  assert.equal(spec.danger, 'low')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(
    spec.source,
    'packages/core-backend/src/integrations/directory-integration-capabilities-flag.ts#isDirectoryIntegrationCapabilitiesEnabled',
  )
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isDirectoryIntegrationCapabilitiesEnabled\(/)
  assert.ok(
    module.includes("env.DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED === 'true'"),
    'the reader compares the exact literal (no trim, no lowercase)',
  )
  assert.doesNotMatch(module.replace(/\/\*[\s\S]*?\*\//g, ''), /toLowerCase\(\)|\.trim\(\)/, 'the reader must not fold case or trim')
  assert.match(spec.purpose, /Default OFF/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on']) {
    assert.equal(isActivated(spec, value), false, String(value))
  }
  for (const value of ['TRUE', '1', 'yes', 'on']) {
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${value} looks on but is not the exact literal`)
  }
  assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  assert.equal(isMisconfiguredTruthy(spec, ''), false)
})

// ── User notification preferences (AGENTS.md: every env flag is registered) ──
// Derived from READ SITES: every `USER_NOTIFICATION_*_ENABLED` token under packages/core-backend/src
// joins the population as soon as source reads it, so a sibling switch added to this family later
// fails completeness until it is registered.
function userNotificationFlagsInSource() {
  return grepFlagTokens('USER_NOTIFICATION_[A-Z_0-9]+')
    .filter((t) => t.endsWith('_ENABLED'))
    .sort()
}

test('user notification preferences: the read-site scan finds the registered key (non-vacuous)', () => {
  assert.deepEqual(userNotificationFlagsInSource(), ['USER_NOTIFICATION_PREFERENCES_ENABLED'])
})

test('user notification preferences: a key absent from the manifest is reported by the completeness comparison', () => {
  const manifestKeys = new Set(GLOBAL_HISTORY_FLAG_KEYS.filter((key) => key !== 'USER_NOTIFICATION_PREFERENCES_ENABLED'))
  const missing = userNotificationFlagsInSource().filter((flag) => !manifestKeys.has(flag))
  assert.deepEqual(missing, ['USER_NOTIFICATION_PREFERENCES_ENABLED'])
})

test('USER_NOTIFICATION_PREFERENCES_ENABLED: exact true (no case folding), danger medium, independent, predicate source compares the literal', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.USER_NOTIFICATION_PREFERENCES_ENABLED
  assert.ok(spec, 'USER_NOTIFICATION_PREFERENCES_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'byte-exact family: the reader neither trims nor lowercases')
  assert.equal(spec.danger, 'medium')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(
    spec.source,
    'packages/core-backend/src/notifications/notification-flags.ts#isUserNotificationPreferencesEnabled',
  )
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isUserNotificationPreferencesEnabled\(/)
  assert.ok(
    module.includes("env.USER_NOTIFICATION_PREFERENCES_ENABLED === 'true'"),
    'the reader compares the exact literal (no trim, no lowercase)',
  )
  assert.doesNotMatch(module.replace(/\/\*[\s\S]*?\*\//g, ''), /toLowerCase\(\)|\.trim\(\)/, 'the reader must not fold case or trim')
  assert.match(spec.purpose, /Default OFF/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', ' true ', '1', 'yes', 'on']) {
    assert.equal(isActivated(spec, value), false, String(value))
  }
  for (const value of ['TRUE', '1', 'yes', 'on']) {
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${value} looks on but is not the exact literal`)
  }
  assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  assert.equal(isMisconfiguredTruthy(spec, ''), false)
})

test('DINGTALK_TODO_MIRROR_ENABLED: the registry evaluates the same input matrix exactly like the runtime reader', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.DINGTALK_TODO_MIRROR_ENABLED
  assert.ok(spec, 'DINGTALK_TODO_MIRROR_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, true, 'the runtime reader trims and lowercases, so the registry must too')
  assert.equal(spec.danger, 'medium')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.doesNotMatch(spec.purpose, /exact literal/i, 'the purpose must not claim exact-literal behaviour')
  // The runtime reader is a TypeScript module; it is read as text (Node 20 has no type stripping) and its
  // single return expression is evaluated as-is, so this compares against what the runtime really runs.
  const runtimePath = 'packages/core-backend/src/integrations/dingtalk/todo-mirror-flag.ts'
  assert.ok(spec.source.startsWith(`${runtimePath}:`), 'the source cites the runtime reader first')
  const module = readRepoSource(runtimePath)
  const match = module.match(/export function isDingTalkTodoMirrorEnabled\([^)]*\)[^{]*\{\n\s*return ([^\n]+)\n\}/)
  assert.ok(match, 'isDingTalkTodoMirrorEnabled is a single return expression')
  const expression = match[1]
  assert.equal(expression, "String(env[DINGTALK_TODO_MIRROR_ENABLED] ?? '').trim().toLowerCase() === 'true'")
  // The env key comes from the runtime module's own constant, so a renamed key cannot pass silently.
  const keyMatch = module.match(/export const DINGTALK_TODO_MIRROR_ENABLED = '([^']+)'/)
  assert.ok(keyMatch, 'the runtime module declares its env key as a constant')
  assert.equal(keyMatch[1], spec.key, 'the runtime reads the same env key the registry describes')
  const runtimeExpression = new Function('env', 'DINGTALK_TODO_MIRROR_ENABLED', `return ${expression}`)
  const runtimeReader = (raw) => runtimeExpression(raw === undefined ? {} : { [keyMatch[1]]: raw }, keyMatch[1])
  const matrix = ['true', 'TRUE', ' true ', 'True', undefined, '', 'false', '1', 'yes']
  for (const value of matrix) {
    assert.equal(isActivated(spec, value), runtimeReader(value), `registry and runtime disagree on ${JSON.stringify(value)}`)
  }
  // Positive control: the matrix really has both outcomes, so agreement is not vacuous.
  assert.deepEqual(matrix.map(runtimeReader), [true, true, true, true, false, false, false, false, false])
  // isMisconfiguredTruthy follows isActivated: a value the runtime honours is not flagged as a footgun.
  for (const value of ['TRUE', 'True', ' true ']) assert.equal(isMisconfiguredTruthy(spec, value), false, value)
  for (const value of ['1', 'yes']) assert.equal(isMisconfiguredTruthy(spec, value), true, value)
})

// ── Security action proofs (AGENTS.md: every env flag is registered) ─────────────────────────────────
// Derived from READ SITES: every `SECURITY_ACTION_*_ENABLED` token under packages/core-backend/src joins
// the population as soon as source reads it. The `_ENABLED` suffix keeps the policy constants and error
// codes of the same family (SECURITY_ACTION_PURPOSES, SECURITY_ACTION_UNAVAILABLE, ...) out of it.
function securityActionFlagsInSource() {
  return grepFlagTokens('SECURITY_ACTION_[A-Z_0-9]+')
    .filter((t) => t.endsWith('_ENABLED'))
    .sort()
}

test('security action flags: the read-site scan finds the registered key (non-vacuous)', () => {
  assert.deepEqual(securityActionFlagsInSource(), ['SECURITY_ACTION_PROOF_ENABLED'])
})

test('SECURITY_ACTION_PROOF_ENABLED: exact true, danger high, independent, predicate source compares the literal, migration on disk', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.SECURITY_ACTION_PROOF_ENABLED
  assert.ok(spec, 'SECURITY_ACTION_PROOF_ENABLED must be registered in the manifest')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'byte-exact family: the reader neither trims nor lowercases')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(
    spec.source,
    'packages/core-backend/src/auth/security-action-proof-flag.ts#isSecurityActionProofEnabled; packages/core-backend/src/routes/security-actions.ts#securityActionsRouter',
  )
  const [flagSource, routeSource] = spec.source.split('; ').map((entry) => readRepoSource(entry.split('#')[0]))
  assert.match(flagSource, /export function isSecurityActionProofEnabled\(/)
  assert.ok(flagSource.includes("env.SECURITY_ACTION_PROOF_ENABLED === 'true'"), 'the reader compares the exact literal (no trim, no lowercase)')
  assert.doesNotMatch(flagSource, /toLowerCase\(\)|\.trim\(\)/, 'the reader must not fold case or trim')
  assert.match(routeSource, /export function securityActionsRouter\(\): Router \| null/)
  assert.ok(routeSource.includes('if (!isSecurityActionProofEnabled()) return null'), 'the router factory returns null while OFF')
  const migrations = readdirSync(path.join(REPO_ROOT, 'packages/core-backend/src/db/migrations'))
    .filter((name) => name.startsWith('zzzz20261106120000_create_security_action_challenges'))
  assert.deepEqual(migrations, ['zzzz20261106120000_create_security_action_challenges.ts'])
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /byte-identical/)
  assert.match(spec.purpose, /zzzz20261106120000_create_security_action_challenges/)
  assert.match(spec.purpose, /Not a grant/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', ' true ', '1', 'yes', 'on']) {
    assert.equal(isActivated(spec, value), false, String(value))
  }
  for (const value of ['TRUE', '1', 'yes', 'on']) {
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${value} looks on but is not the exact literal`)
  }
  assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  assert.equal(isMisconfiguredTruthy(spec, ''), false)
})

// ── Approval-routing source requirement (AGENTS.md: every env flag is registered) ──
// Derived from READ SITES: every `APPROVAL_ROUTING_*_ENABLED` token under packages/core-backend/src joins the
// population, so a sibling switch added to this family later fails completeness until it is registered.
// The same prefix is also used by error codes (APPROVAL_ROUTING_POLICY_REQUIRED, ..._MISCONFIGURED), which
// are not flags: the `_ENABLED` suffix filter is what tells them apart.
function approvalRoutingTokensInSource() {
  return grepFlagTokens('APPROVAL_ROUTING_[A-Z_0-9]+').sort()
}

function approvalRoutingFlagsInSource() {
  return approvalRoutingTokensInSource().filter((t) => t.endsWith('_ENABLED')).sort()
}

test('approval-routing family: the read-site scan finds exactly the registered key (non-vacuous), error codes are filtered out', () => {
  assert.deepEqual(approvalRoutingFlagsInSource(), ['APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED'])
  const all = approvalRoutingTokensInSource()
  assert.ok(
    all.some((t) => !t.endsWith('_ENABLED')),
    'the family prefix also matches error-code tokens; the suffix filter must be what excludes them',
  )
  assert.ok(approvalRoutingFlagsInSource().every((t) => GLOBAL_HISTORY_FLAG_KEYS.includes(t)))
})

test('APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED: exact true (no case folding), danger high, independent, predicate source compares the literal', () => {
  const key = 'APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec, `${key} must be registered in the manifest`)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'byte-exact: the reader neither trims nor lowercases')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(
    spec.source,
    'packages/core-backend/src/directory/pull-source-rule.ts#isApprovalRoutingRequirePolicyEnabled',
  )
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isApprovalRoutingRequirePolicyEnabled\(/)
  assert.ok(
    module.includes(`env.${key} === 'true'`),
    'the reader compares the exact literal (no trim, no lowercase)',
  )
  assert.doesNotMatch(module, /toLowerCase\(\)|\.trim\(\)/, 'the reader must not fold case or trim')
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /byte-identical/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', ' true ', '1', 'yes', 'on']) {
    assert.equal(isActivated(spec, value), false, String(value))
  }
  for (const value of ['TRUE', '1', 'yes', 'on']) {
    assert.equal(isMisconfiguredTruthy(spec, value), true, `${value} looks on but is not the exact literal`)
  }
  assert.equal(isMisconfiguredTruthy(spec, 'true'), false)
  assert.equal(isMisconfiguredTruthy(spec, ''), false)
  assert.equal(isMisconfiguredTruthy(spec, undefined), false)
})

test('AUTH_SELF_REGISTRATION_ENABLED and AUTH_TRUSTED_PROXY_COUNT: every environment template states the default and how to count proxies', () => {
  for (const template of ['.env.example', 'docker/app.env.example', 'docker/app.staging.env.example',
    'docker/app.env.multitable-onprem.template', 'docker/app.env.attendance-onprem.template', 'docker/app.env.attendance-onprem.ready.env']) {
    const text = readRepoSource(template)
    const lines = text.split('\n').filter((line) => /AUTH_(SELF_REGISTRATION_ENABLED|TRUSTED_PROXY_COUNT)=/.test(line))
    assert.deepEqual(lines, ['AUTH_SELF_REGISTRATION_ENABLED=false', 'AUTH_TRUSTED_PROXY_COUNT=1'], template)
    assert.match(text, /nginx only = 1, TLS proxy \+ nginx = 2/, template)
  }
})

test('APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED: both environment templates list it as a commented sample that is OFF', () => {
  for (const template of ['docker/app.env.example', 'docker/app.staging.env.example']) {
    const text = readRepoSource(template)
    const lines = text.split('\n').filter((line) => line.includes('APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED='))
    assert.deepEqual(lines, ['# APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED=false'], template)
    assert.match(text, /already in the multi-source, no-policy state/, template)
  }
})

// Turning the switch off does not undo everything the package introduces. The registry entry and both
// environment templates state the two rules that hold whatever the switch says, in the same words, so an
// operator who reads either one before a rollback finds them.
test('APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED: the registry entry and both environment templates state the two rules that do not depend on the switch', () => {
  const sentence =
    'Two rules do not depend on this switch: an approval_routing policy cannot be cleared while the organisation has two or more active pull sources, and an entry that adds a pull source of a further provider is always checked. Turning the switch off again leaves both in force.'
  const purpose = GLOBAL_HISTORY_FLAG_BY_KEY.APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED.purpose
  assert.equal(purpose.split(sentence).length - 1, 1, 'the registry entry states the sentence exactly once')
  // The "Off:" clause names what is byte-identical and is followed directly by the sentence.
  assert.match(purpose, /Off: routing resolution and the legacy integration write paths \(creating an integration, the generic integration save\) are byte-identical to before the switch existed\. Two rules do not depend on this switch:/)
  for (const template of ['docker/app.env.example', 'docker/app.staging.env.example']) {
    // Comment lines, re-flowed: strip the leading "# " of each line and join.
    const comment = readRepoSource(template)
      .split('\n')
      .filter((line) => line.startsWith('#'))
      .map((line) => line.replace(/^#\s?/, ''))
      .join(' ')
    assert.equal(comment.split(sentence).length - 1, 1, `${template} states the sentence exactly once`)
  }
})

// What an operator checks before turning the switch on, and when to check again, is stated in the same
// words in the registry entry and in both environment templates: the rule counts active sources only and
// treats rows of one enterprise as one source, so these two counts are what the switch does not cover.
test('APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED: the registry entry and both environment templates state the two counts to read before turning the switch on, and when to read them again', () => {
  const sentence =
    'Before turning it on, two read-only counts must be zero in the environment: linked active accounts under pull-type sources that are not active, and groups of rows of one external enterprise in which a row is unverified or the applications differ. Take both again right after turning it on, and after every manual sync, link or admission on a pull-type source that is not active, every second row created for one enterprise, and every policy clear.'
  const purpose = GLOBAL_HISTORY_FLAG_BY_KEY.APPROVAL_ROUTING_REQUIRE_POLICY_ENABLED.purpose
  assert.equal(purpose.split(sentence).length - 1, 1, 'the registry entry states the sentence exactly once')
  assert.ok(purpose.endsWith(sentence), 'the sentence closes the registry entry')
  for (const template of ['docker/app.env.example', 'docker/app.staging.env.example']) {
    const comment = readRepoSource(template)
      .split('\n')
      .filter((line) => line.startsWith('#'))
      .map((line) => line.replace(/^#\s?/, ''))
      .join(' ')
    assert.equal(comment.split(sentence).length - 1, 1, `${template} states the sentence exactly once`)
    // It follows the advice to set policies first and precedes the note on the exact literal.
    assert.ok(comment.includes(`set their policies before turning it on. ${sentence} Exact literal 'true' only.`), template)
  }
})


test('personal approval channels require exact opt-in and never fall back from DingTalk to WeCom', () => {
  const dingTalk = GLOBAL_HISTORY_FLAG_BY_KEY.APPROVAL_PERSONAL_DINGTALK_ENABLED
  const weCom = GLOBAL_HISTORY_FLAG_BY_KEY.APPROVAL_PERSONAL_WECOM_ENABLED
  const source = 'packages/core-backend/src/services/approval-personal-policy.ts'
  const policy = readRepoSource(source)
  assert.deepEqual(grepFlagTokens('APPROVAL_PERSONAL_[A-Z_0-9]+_ENABLED', { file: source }).sort(), [dingTalk.key, weCom.key])
  for (const spec of [dingTalk, weCom]) {
    assert.equal(spec.source, source + '#approvalNoticeChannel')
    assert.ok(policy.includes(`env.${spec.key} === 'true'`))
    assert.equal(spec.type, 'boolean')
    assert.equal(spec.danger, 'high')
    assert.deepEqual(spec.conflictsWith, [])
    assert.equal(isActivated(spec, 'true'), true)
    for (const raw of [undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', '1', 'yes', 'on']) {
      assert.equal(isActivated(spec, raw), false, spec.key)
    }
  }
  assert.deepEqual(dingTalk.dependsOn, ['EXTERNAL_NOTIFICATION_DELIVERY_ENABLED', 'USER_NOTIFICATION_PREFERENCES_ENABLED', 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'])
  assert.deepEqual(weCom.dependsOn, dingTalk.dependsOn)
  const both = {
    EXTERNAL_NOTIFICATION_DELIVERY_ENABLED: 'true',
    USER_NOTIFICATION_PREFERENCES_ENABLED: 'true',
    DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED: 'true',
    [dingTalk.key]: 'true',
    [weCom.key]: 'true',
  }
  assert.equal(isActivatedIn(dingTalk, both), true)
  assert.equal(isActivatedIn(weCom, both), false)
  assert.equal(isActivatedIn(weCom, { ...both, [dingTalk.key]: 'TRUE' }), true)
})

test('external notification delivery: read-site registration is complete and non-vacuous', () => {
  const keys = grepFlagTokens('EXTERNAL_NOTIFICATION_[A-Z_0-9]+').filter((key) => key.endsWith('_ENABLED')).sort()
  assert.deepEqual(keys, ['EXTERNAL_NOTIFICATION_DELIVERY_ENABLED'])
  assert.deepEqual(keys.filter((key) => !GLOBAL_HISTORY_FLAG_KEYS.includes(key)), [])
  const withoutDelivery = GLOBAL_HISTORY_FLAG_KEYS.filter((key) => key !== 'EXTERNAL_NOTIFICATION_DELIVERY_ENABLED')
  assert.deepEqual(keys.filter((key) => !withoutDelivery.includes(key)), ['EXTERNAL_NOTIFICATION_DELIVERY_ENABLED'])
})

test('EXTERNAL_NOTIFICATION_DELIVERY_ENABLED: exact literal, high danger and both prerequisites', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.EXTERNAL_NOTIFICATION_DELIVERY_ENABLED
  assert.ok(spec)
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.caseInsensitive, undefined)
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, ['USER_NOTIFICATION_PREFERENCES_ENABLED', 'DIRECTORY_INTEGRATION_CAPABILITIES_ENABLED'])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/notifications/notification-flags.ts#isExternalNotificationDeliveryEnabled')
  assert.ok(readRepoSource(spec.source.split('#')[0]).includes("env.EXTERNAL_NOTIFICATION_DELIVERY_ENABLED === 'true'"))
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /409 NOTIFICATION_DELIVERY_DISABLED/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of [undefined, '', 'false', '0', 'TRUE', 'True', ' true', 'true ', ' true ', '1', 'yes', 'on']) {
    assert.equal(isActivated(spec, value), false, String(value))
  }
})

test('account center read flag is independent and exact true', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.ACCOUNT_CENTER_READ_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.danger, 'low')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/account-center/read-flag.ts#isAccountCenterReadEnabled')
  assert.match(readFileSync(path.join(REPO_ROOT, spec.source.split('#')[0]), 'utf8'), /export function isAccountCenterReadEnabled\(/)
  for (const value of [undefined, '', 'false', 'TRUE', ' true', 'true ', '1', 'yes']) assert.equal(isActivated(spec, value), false)
  assert.equal(isActivated(spec, 'true'), true)
})

test('local member profiles require exact true', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.LOCAL_MEMBER_PROFILE_ENABLED
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.danger, 'high')
  assert.equal(spec.source, 'packages/core-backend/src/directory/local-member-profile-flag.ts#localMemberProfileEnabled')
  assert.match(readRepoSource(spec.source.split('#')[0]), /return process\.env\.LOCAL_MEMBER_PROFILE_ENABLED === 'true'/)
  for (const value of [undefined, '', 'false', 'TRUE', ' true', 'true ', '1']) assert.equal(isActivated(spec, value), false)
  assert.equal(isActivated(spec, 'true'), true)
})

test('employee directory phone publication requires exact true', () => {
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY.EMPLOYEE_DIRECTORY_PHONE_ENABLED
  assert.ok(spec)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined)
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.danger, 'high')
  assert.equal(spec.source, 'packages/core-backend/src/employee-directory/phone-policy.ts#directoryPhoneEnabled')
  const source = readRepoSource(spec.source.split('#')[0])
  assert.match(source, /export function directoryPhoneEnabled\(\): boolean \{\s*return process\.env\.EMPLOYEE_DIRECTORY_PHONE_ENABLED === 'true'\s*\}/)
  for (const value of [undefined, '', 'false', 'TRUE', ' true', 'true ', '1']) assert.equal(isActivated(spec, value), false)
  assert.equal(isActivated(spec, 'true'), true)
})

// ── MO-A1b: the multi-organization family (ADR v5 C.0). MO-A2b adds MULTI_ORG_ENABLED. ──

function multiOrgTokensInSource() {
  return grepFlagTokens('MULTI_ORG_[A-Z_0-9]+').sort()
}

function multiOrgFlagsInSource() {
  return [...new Set(multiOrgTokensInSource().filter((t) => t.endsWith('_ENABLED')))].sort()
}

test('multi-organization family: the read-site scan finds exactly the registered key (non-vacuous), the refusal code is filtered out', () => {
  assert.deepEqual(multiOrgFlagsInSource(), ['MULTI_ORG_DIRECTORY_SOURCES_ENABLED', 'MULTI_ORG_ENABLED'])
  assert.ok(multiOrgTokensInSource().includes('MULTI_ORG_DISABLED'), 'the family prefix also matches the refusal code; the suffix filter must be what excludes it')
  assert.ok(multiOrgFlagsInSource().every((t) => GLOBAL_HISTORY_FLAG_KEYS.includes(t)))
})

test('MULTI_ORG_DIRECTORY_SOURCES_ENABLED: exact true (no case folding), danger high, independent, the predicate compares the literal', () => {
  const key = 'MULTI_ORG_DIRECTORY_SOURCES_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec, `${key} must be registered in the manifest`)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'byte-exact: the reader neither trims nor lowercases')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [])
  assert.deepEqual(spec.conflictsWith, [])
  assert.equal(spec.source, 'packages/core-backend/src/directory/org-directory-sources.ts#isDirectorySourceCommandsEnabled')
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isDirectorySourceCommandsEnabled\(\): boolean \{\n  return process\.env\.MULTI_ORG_DIRECTORY_SOURCES_ENABLED === 'true'\n\}/)
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /never relaxes the database/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false, String(value))
})

test('MULTI_ORG_ENABLED: exact true (no case folding), danger high, its prerequisites and exclusions, the predicate compares the literal and strict mode uses it', () => {
  const key = 'MULTI_ORG_ENABLED'
  const spec = GLOBAL_HISTORY_FLAG_BY_KEY[key]
  assert.ok(spec, `${key} must be registered in the manifest`)
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.activationValue, 'true')
  assert.equal(spec.caseInsensitive, undefined, 'byte-exact: the reader neither trims nor lowercases')
  assert.equal(spec.danger, 'high')
  assert.deepEqual(spec.dependsOn, [
    'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED',
    'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED',
    'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED',
  ])
  assert.deepEqual(spec.conflictsWith, ['DINGTALK_AUTH_AUTO_LINK_EMAIL', 'DINGTALK_AUTH_AUTO_PROVISION', 'RBAC_BYPASS', 'ENABLE_PLM', 'ENABLE_METRICS_STREAM'])
  assert.equal(spec.source, 'packages/core-backend/src/org/multi-org-mode.ts#isMultiOrgEnabled')
  const module = readRepoSource(spec.source.split('#')[0])
  assert.match(module, /export function isMultiOrgEnabled\(env: NodeJS\.ProcessEnv = process\.env\): boolean \{\n  return env\.MULTI_ORG_ENABLED === 'true'\n\}/)
  // The one other read of the variable is strict mode, through the predicate.
  assert.match(module, /return isMultiOrgEnabled\(env\) && sealed/)
  assert.equal((module.match(/MULTI_ORG_ENABLED ===/g) ?? []).length, 1)
  assert.match(spec.purpose, /Default OFF/)
  assert.match(spec.purpose, /never relaxes the database/)
  assert.match(spec.purpose, /registry\/close/)
  assert.equal(isActivated(spec, 'true'), true)
  for (const value of ['TRUE', ' true', 'true ', '1', 'yes', '', undefined]) assert.equal(isActivated(spec, value), false, String(value))
})
