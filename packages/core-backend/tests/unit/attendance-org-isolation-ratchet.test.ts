import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import Module from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'

// Vitest 1.x debounces reporter updates for 10 ms. Give it time to flush results
// during this CPU-bound suite, before a long sequence of scans starves worker IPC.
let completedScans = 0
afterEach(() => {
  completedScans += 1
  if (completedScans % 8 === 0) return delay(20)
})

// AOI-0 ratchet and discovery guard (ADR census-and-adr v3.1 §1.2), pin schema 4 (AOI-0 round 3,
// ruling I1: counted on a parsed syntax tree). The pins live in attendance-org-isolation-ratchet.pins.json
// beside this file; the counting and the merge-base comparison live in
// scripts/ops/attendance-org-isolation-ratchet.mjs (also run by the workflow
// attendance-org-isolation-ratchet.yml with full history). Regenerate the measured parts of the pins
// with `node scripts/ops/attendance-org-isolation-ratchet.mjs pin`.

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const scriptPath = fileURLToPath(new URL('../../../../scripts/ops/attendance-org-isolation-ratchet.mjs', import.meta.url))
const ratchet = await import('../../../../scripts/ops/attendance-org-isolation-ratchet.mjs')
const pins = JSON.parse(readFileSync(new URL('./attendance-org-isolation-ratchet.pins.json', import.meta.url), 'utf8'))
const FIXTURE_DIR = 'packages/core-backend/tests/fixtures/attendance-org-isolation-ratchet'
const fixture = (name: string) => readFileSync(new URL(`../fixtures/attendance-org-isolation-ratchet/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const HEAVY = 120_000

// The ADR's token lists, copied here on purpose: changing a list means changing this file too.
const ADR_PLUGIN_TOKENS = [
  'getOrgId(', 'resolveAttendanceGroupRouteActorContext', 'resolvePunchOrgIdV1', 'req.query.orgId',
  'req.query?.orgId', 'req.body?.orgId', '.data.orgId', 'x-org-id', 'DEFAULT_ORG_ID', 'loadDefaultRule',
  'getAuthenticatedOrgId(', 'resolveAuthenticatedAttendanceOrg(', 'extractRequestedPunchOrgIdV1',
  'authenticatedTenantId', 'getAttendanceRulesMeOrgId', 'x-tenant-id', "'default'",
  'body?.orgId', 'query?.orgId', 'body.orgId', 'query.orgId', '.tenantId', 'getOrgId',
]
const ADR_CORE_TOKENS = [
  'x-org-id', 'authenticatedTenantId', 'x-tenant-id', "'default'",
  // The trace kind `global_default_rule` is spelled as a quoted literal token, counted as `'default'` is
  // (round-4 ruling J3, follow-up): its uses are string values, which J3 no longer reads for a word.
  'resolveAttendanceOnboardingOrgId', 'DEFAULT_ATTENDANCE_ORG_ID', 'resolveCalendarSlaOrgId', "'global_default_rule'",
  'orgId ??', 'body.orgId', 'query.orgId', 'workspaceId',
  'body?.orgId', 'query?.orgId', '.data.orgId',
]
const ADR_DISCOVERY_TOKENS = [
  'x-org-id', 'orgId ??', "'default'", 'query.orgId', 'body.orgId', 'authenticatedTenantId', 'x-tenant-id',
  'workspaceId', 'DEFAULT_ORG_ID', 'DEFAULT_ATTENDANCE_ORG_ID', 'body?.orgId', 'query?.orgId', '.data.orgId',
]
// AOI-0 round 2 (H6 d): the request-org helpers named as functions in seal.stays, counted as plugin tokens.
const AOI0_HELPER_TOKENS = [
  'attendanceImportOrgSelectorValues', 'resolveAttendanceFixedScheduleRouteActorContext', 'resolveHolidayWritePayload',
  'readAttendanceSessionOrgSelectorsV1', 'resolveAttendanceFixedScheduleSelfRouteIdentity', 'resolveAttendanceRecordReadIdentity',
]
const DISPLAY_RULE_OPTION = 'allowBuiltinRuleForDisplay:'
const LENIENT_RULE_MODE = "loadDefaultRule(..., 'lenient')"
const AOI8_TOKENS = [DISPLAY_RULE_OPTION, LENIENT_RULE_MODE]
const FORM_NAMES = ['request-org-member', 'request-org-binding', 'org-header-read', 'helper-call', 'attendanceOrgId']
// The 15 core files classified by the ADR census, plus the three that the round-3 request-shaped rule
// adds: each reads `request.orgId` on a typed operation input named `request` (not an HTTP request).
const ADR_DISCOVERY_FILES = [
  'attendance/attendance-multitable-cleaning-authority.ts', 'attendance/w4c0-identity.ts', 'attendance/w4c2-live-scheduled-boundary.ts',
  'attendance/w7-resolver/w7-composite-lock-order.ts', 'auth/AuthService.ts', 'routes/admin-directory-routing-policy.ts',
  'routes/admin-users.ts', 'routes/attendance-admin.ts', 'services/ApprovalProductService.ts', 'services/ApprovalTemplateGroupService.ts',
  'services/AttendanceCalculationGroupMembership.ts', 'services/AttendanceDecisionTrace.ts', 'services/AttendanceSetupReadinessAggregate.ts',
  'types/approval-product.ts', 'types/plugin.ts',
]
// MO-H1: the member settings of stock preparation take the verified session organization as a parameter, and the sheet
// scope of plugins asks for it.
const MOH1_DISCOVERY_FILES = ['multitable/plugin-scope.ts', 'services/stock-preparation-members.ts']
// MO-H4: somebody given a role of attendance is looked up among the people of the verified organization.
const MOH4_DISCOVERY_FILES = ['admin/attendance-role-target-read.ts']
const ROUND3_DISCOVERY_FILES = ['attendance/w4c0-operation-registry.ts', 'attendance/w4c3a-import-rollback-boundary.ts', 'attendance/w4c3b-central-approval-hooks.ts']
const IX = 'plugins/plugin-attendance/index.cjs'

// Measures a tree overlaid in memory, regenerates its pins (so only the base comparison can fail)
// and runs what `compare` runs against the committed pins (or `basePins`) as the base.
function evaluateOverlay(overlay: Record<string, string | null>, headPinsIn = pins, basePins = pins) {
  const source = ratchet.createSource(repoRoot, overlay)
  const { pins: headPins, problems } = ratchet.buildPins(source, headPinsIn)
  expect(problems, 'the overlay keeps every seal stays entry anchored').toEqual([])
  return { headPins, ...ratchet.evaluate({ source, headPins, base: { status: 'present', pins: basePins } }) }
}
// What `compare` runs, without regenerating the pins first (a fail-closed throw surfaces here).
const evaluateCommitted = (overlay: Record<string, string | null>) =>
  ratchet.evaluate({ source: ratchet.createSource(repoRoot, overlay), headPins: pins, base: { status: 'present', pins } })
// A trade: the base is the tree with `baseOverlay`, pinned; HEAD is the tree with `headOverlay`.
function tradeProblems(baseOverlay: Record<string, string | null>, headOverlay: Record<string, string | null>) {
  const { pins: basePins, problems } = ratchet.buildPins(ratchet.createSource(repoRoot, baseOverlay), pins)
  expect(problems, 'the base overlay keeps every seal stays entry anchored').toEqual([])
  return evaluateOverlay(headOverlay, pins, basePins).problems
}
const indexText = readFileSync(new URL('../../../../plugins/plugin-attendance/index.cjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const engineText = readFileSync(new URL('../../../../plugins/plugin-attendance/engine/index.cjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const appendIx = (...lines: string[]) => ({ [IX]: `${indexText}\n${lines.join('\n')}\n` })
const rise = (group: string, table: 'plugin' | 'forms', token: string, by = 1) =>
  `cell rose ${pins[table][group][token]} -> ${pins[table][group][token] + by}: ${table}.${group}|${token}`
const sealRise = (group: string, token: string, by = 1) =>
  `seal distance rose ${pins.seal.goes[group][token]} -> ${pins.seal.goes[group][token] + by}: seal.goes.${group}|${token} (no waiver path)`
// A git child process that cannot be redirected to another repository by inherited GIT_* variables.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

describe('AOI ratchet: pins equal the source, cell by cell', () => {
  const measured = ratchet.measure(repoRoot, pins.tokens, pins.exclusions)
  const seal = ratchet.measureSeal(repoRoot, pins.seal, pins.exclusions, pins.tokens)

  it('uses the ADR token lists (23 plugin + 6 helpers x 3 groups, 15 core, 13 discovery) plus the core getOrgId( row, the forms and the helpers', () => {
    expect(pins.schema).toBe(ratchet.PIN_SCHEMA)
    expect(ratchet.PIN_SCHEMA).toBe(4)
    expect(pins.tokens.plugin).toEqual([...ADR_PLUGIN_TOKENS, ...AOI0_HELPER_TOKENS, ...AOI8_TOKENS])
    expect(pins.tokens.core).toEqual(ADR_CORE_TOKENS)
    expect(pins.tokens.discovery).toEqual(ADR_DISCOVERY_TOKENS)
    expect(pins.tokens.coreExtra).toEqual(['getOrgId('])
    expect(pins.tokens.forms).toEqual(FORM_NAMES)
    expect(Object.keys(ratchet.FORMS)).toEqual(FORM_NAMES)
    expect(pins.tokens.discoveryForms).toEqual(ratchet.DISCOVERY_FORMS)
    expect(pins.tokens.discoveryForms).not.toContain('attendanceOrgId')
    expect(pins.seal.tokens).toEqual(['body?.orgId', 'query?.orgId', 'body.orgId', 'query.orgId', '.tenantId', 'getOrgId'])
    for (const key of ['pluginComments', 'coreComments', 'coreExtraComments', 'lexer']) expect(pins, key).not.toHaveProperty(key)
  })

  it('every ADR and helper token has a syntax-node meaning', () => {
    for (const token of new Set([...pins.tokens.plugin, ...pins.tokens.core, ...pins.tokens.coreExtra, ...pins.tokens.discovery])) {
      expect(() => ratchet.parseToken(token), token).not.toThrow()
    }
    expect(() => ratchet.parseToken('req.query[orgId]')).toThrow(/no syntax-node meaning/)
  })

  it('H6(d) / I1(b): every function named by a seal.stays entry is a counted plugin token and a pinned helper call; so is every call-shaped ADR token', () => {
    const named = [...new Set(pins.seal.stays.map((stay: { function?: string }) => stay.function).filter(Boolean))] as string[]
    expect(named.filter((name) => !pins.tokens.plugin.includes(name))).toEqual([])
    expect(named.filter((name) => !pins.tokens.helperCalls.includes(name))).toEqual([])
    const callTokens = ADR_PLUGIN_TOKENS.filter((token) => token.endsWith('(')).map((token) => token.slice(0, -1))
    expect(callTokens.filter((name) => !pins.tokens.helperCalls.includes(name))).toEqual([])
    expect(AOI0_HELPER_TOKENS.filter((name) => !pins.tokens.helperCalls.includes(name))).toEqual([])
  })

  it('every plugin, forms, core, coreExtra and coreForms cell, the discovery set and the seal distances equal the pins', () => {
    const differences = ratchet.diffPins(pins, measured, seal.goes)
    expect(differences, 'run the pin command in the same change (cells only go down; a rise needs a waiver)').toEqual([])
  })

  it('discovery: the 15 ADR-classified core files, the 3 the round-3 request-shaped rule adds and the 2 of MO-H1', () => {
    expect(measured.discovery).toEqual([...ADR_DISCOVERY_FILES, ...ROUND3_DISCOVERY_FILES, ...MOH1_DISCOVERY_FILES, ...MOH4_DISCOVERY_FILES].sort())
    expect(measured.discovery).toEqual(pins.discovery)
    expect(Object.keys(pins.core).sort()).toEqual(pins.discovery)
    for (const file of ROUND3_DISCOVERY_FILES) expect(pins.coreForms[file]['request-org-member'], file).toBeGreaterThan(0)
  })

  it('seal targets for the six v3.1 tokens are anchored to real lines inside the named functions', () => {
    expect(seal.problems).toEqual([])
    for (const stay of pins.seal.stays) {
      expect(stay.why.length, `${stay.file}: ${stay.text}`).toBeGreaterThan(20)
    }
  })

  it('a seal stays entry with an unknown group is a problem, and pin refuses to render while stays are unanchored', () => {
    const odd = clone(pins)
    odd.seal.stays = [...odd.seal.stays, { ...odd.seal.stays[0], group: 'other' }]
    expect(ratchet.measureSeal(repoRoot, odd.seal, [], pins.tokens).problems).toEqual(['seal stays entry has an unknown group: other'])
    const unanchored = clone(pins)
    unanchored.seal.stays = [...unanchored.seal.stays, { group: 'ix', file: ratchet.PLUGIN_INDEX, text: 'const absent = getOrgId(req)', tokens: ['getOrgId'], why: 'a line that is not in the source at all' }]
    expect(() => ratchet.renderPins(repoRoot, unanchored)).toThrow(/seal stays entry not anchored/)
    expect(ratchet.renderPins(repoRoot, pins)).toBe(readFileSync(new URL('./attendance-org-isolation-ratchet.pins.json', import.meta.url), 'utf8').replace(/\r\n/g, '\n'))
  }, HEAVY)

  it('pins three direct AOI-8 helper options and six direct lenient rule reads', () => {
    expect(pins.waivers).toEqual([
      expect.objectContaining({ cell: 'plugin.ix|' + DISPLAY_RULE_OPTION, from: 0, to: 3 }),
      expect.objectContaining({ cell: 'plugin.ix|' + LENIENT_RULE_MODE, from: 0, to: 6 }),
      // PR #7134, merged after AOI-8: the approval-center attendance inbox and the request detail.
      expect.objectContaining({ cell: 'plugin.ix|resolveAttendanceGroupRouteActorContext', from: 49, to: 52 }),
      expect.objectContaining({ cell: 'forms.ix|helper-call', from: 75, to: 76 }),
      // MO-H1: the verified organization handed on to the checks of sheets; no new source of it.
      expect.objectContaining({ cell: 'core|attendance/attendance-multitable-cleaning-authority.ts|authenticatedTenantId', from: 1, to: 2 }),
      expect.objectContaining({ cell: 'core|services/ApprovalProductService.ts|authenticatedTenantId', from: 0, to: 4 }),
      expect.objectContaining({ cell: 'discovery|services/stock-preparation-members.ts', from: 'absent', to: 'present' }),
      expect.objectContaining({ cell: 'core|services/stock-preparation-members.ts|authenticatedTenantId', from: 0, to: 11 }),
      expect.objectContaining({ cell: 'discovery|multitable/plugin-scope.ts', from: 'absent', to: 'present' }),
      expect.objectContaining({ cell: 'core|multitable/plugin-scope.ts|authenticatedTenantId', from: 0, to: 1 }),
      // MO-H14: the acting organization of the role-delegation page before the claim the route already read.
      expect.objectContaining({ cell: 'core|routes/admin-users.ts|orgId ??', from: 1, to: 2 }),
      // MO-H4: the organization a caller verified, handed on to the condition on people; no new source of it.
      expect.objectContaining({ cell: 'discovery|admin/attendance-role-target-read.ts', from: 'absent', to: 'present' }),
      expect.objectContaining({ cell: 'core|admin/attendance-role-target-read.ts|authenticatedTenantId', from: 0, to: 1 }),
      expect.objectContaining({ cell: 'core|routes/admin-users.ts|authenticatedTenantId', from: 1, to: 3 }),
      expect.objectContaining({ cell: 'core|services/stock-preparation-members.ts|authenticatedTenantId', from: 11, to: 12 }),
      // MO-A3b: the same organization handed on to the condition on roles.
      expect.objectContaining({ cell: 'core|routes/admin-users.ts|authenticatedTenantId', from: 3, to: 6 }),
      expect.objectContaining({ cell: 'core|services/stock-preparation-members.ts|authenticatedTenantId', from: 12, to: 36 }),
      // MO-H7a: the same organization handed on to the reads of templates and approvals.
      expect.objectContaining({ cell: 'core|services/ApprovalProductService.ts|authenticatedTenantId', from: 4, to: 10 }),
    ])
    expect(measured.plugin.ix[DISPLAY_RULE_OPTION]).toBe(3)
    expect(measured.plugin.ix[LENIENT_RULE_MODE]).toBe(6)
    expect(ratchet.countToken(`
      resolveWorkContext({allowBuiltinRuleForDisplay: true})
      resolveEffectiveCalendar(db, {['allowBuiltinRuleForDisplay']: !userId})
      buildWorkContextPrefetch(db, {'allowBuiltinRuleForDisplay': true})
    `, DISPLAY_RULE_OPTION)).toBe(3)
    expect(ratchet.countToken(`
      loadDefaultRule(db, org, 'site', 'lenient', posture)
      loadDefaultRule(db, org, 'lenient', mode, posture)
      someOtherCall(db, org, 'site', 'lenient', posture)
    `, LENIENT_RULE_MODE)).toBe(1)
    expect(pins.sealWaivers).toEqual([])
    expect(pins.exclusions).toEqual([])
  })

  it.each([
    ['spread', 'resolveEffectiveCalendar(db, {...shared})'],
    ['shared constant', 'const shared = {allowBuiltinRuleForDisplay: true}; resolveWorkContext(shared); resolveWorkContext(shared)'],
    ['variable argument', 'buildWorkContextPrefetch(db, suppliedOptions)'],
    ['member assignment', 'input.allowBuiltinRuleForDisplay = true'],
    ['computed key variable', "const key = 'allowBuiltinRuleForDisplay'; resolveWorkContext({[key]: true})"],
    ['shorthand variable', 'resolveWorkContext({allowBuiltinRuleForDisplay})'],
    ['wrong argument', 'resolveEffectiveCalendar({allowBuiltinRuleForDisplay: true}, {})'],
    ['unrelated call', 'otherHelper({allowBuiltinRuleForDisplay: true})'],
  ])('refuses an indirect AOI-8 display option through %s', (_name, source) => {
    expect(() => ratchet.countToken(source, DISPLAY_RULE_OPTION)).toThrow(/rule helper.*failing closed/)
  })
})

describe('AOI-2 report resolver route set', () => {
  it('rejects moving the resolver from a census route to a different registration', () => {
    const oldCall = "await resolveAttendanceReportOrgV1(req, res, 'GET /api/attendance/report-fields')"
    const settingsHandler = "      '/api/attendance/settings',\n      withPermission('attendance:admin', async (_req, res) => {"
    expect(indexText).toContain(oldCall)
    expect(indexText).toContain(settingsHandler)

    const moved = indexText
      .replace(oldCall, "'fixture-org'")
      .replace(settingsHandler, settingsHandler
        + "\n        await resolveAttendanceReportOrgV1(_req, res, 'GET /api/attendance/settings')")

    expect(evaluateCommitted({ [IX]: moved }).problems).toEqual([
      'AOI-2 report resolver route set changed. Missing pairs [GET /api/attendance/report-fields]. '
      + 'Extra pairs [GET /api/attendance/settings]. '
      + 'A later slice reusing resolveAttendanceReportOrgV1 must extend REPORT_RESOLVER_ROUTES in the same commit.',
    ])
  }, HEAVY)
})

describe('AOI-3 admin config resolver route set', () => {
  const registration = '    context.api.http.addRoute' + '('
  const aliases = ['approval-flows', 'leave-types', 'overtime-rules', 'payroll-cycles', 'payroll-templates', 'scheduler-scopes']
    .map(path => `POST /api/attendance/${path}/:id/update`)

  it.each([
    ...['payroll-cycles/:id', 'payroll-cycles/:cycleId', 'Payroll-Cycles/:id', 'payroll-cycles/:id/'].map(path => ({
      key: 'GET /api/attendance/payroll-cycles/:id', method: 'GET', path,
      sql: `await db.query('SELECT * FROM attendance_payroll_cycles WHERE id = $1', [req.params.${path.split(':')[1].replace('/', '')}])`,
      before: `${registration}\n      'GET',\n      '/api/attendance/payroll-cycles/:id',`,
    })),
    {
      key: 'POST /api/attendance/leave-types/:id/update', method: 'POST', path: 'leave-types/:id/update',
      sql: "await db.query('UPDATE attendance_leave_types SET name = $2 WHERE id = $1 RETURNING *', [req.params.id, req.body.name])",
      before: "    addAttendanceIdUpdateRoute(context,\n      'PUT',\n      '/api/attendance/leave-types/:id',",
    },
    {
      key: 'POST /api/attendance/scheduler-scopes/:id/update', method: 'POST', path: 'Scheduler-Scopes/:scopeId/update/',
      sql: "await db.query('SELECT 1')",
      before: "    addAttendanceIdUpdateRoute(context,\n      'PUT',\n      '/api/attendance/scheduler-scopes/:id',",
    },
  ])('rejects an earlier duplicate at $method /api/attendance/$path', ({ key, method, path, sql, before }) => {
    expect(indexText).toContain(before)
    const duplicate = `${registration}
      '${method}',
      '/api/attendance/${path}',
      withPermission('attendance:admin', async (req, res) => {
        const rows = ${sql}
        res.json({ ok: true, data: rows[0] })
      })
    )

`
    expect(evaluateCommitted({ [IX]: indexText.replace(before, duplicate + before) }).problems).toEqual([
      `AOI-3 admin config mount registered 2 times: ${key}.`,
    ])
  }, HEAVY)

  it('rejects losing both shared update mounts even if an extra route calls the resolver', () => {
    const update = "await resolveAttendanceAdminConfigOrgV1(req, res, 'PUT /api/attendance/leave-types/:id')"
    const settings = "      '/api/attendance/settings',\n      withPermission('attendance:admin', async (_req, res) => {"
    expect(indexText).toContain(update)
    expect(indexText).toContain(settings)
    const moved = indexText.replace(update, "'fixture-org'").replace(settings, settings
      + "\n        await resolveAttendanceAdminConfigOrgV1(_req, res, 'GET /api/attendance/settings')")
    expect(evaluateCommitted({ [IX]: moved }).problems).toEqual([
      'AOI-3 admin config resolver route set changed. Missing pairs [POST /api/attendance/leave-types/:id/update, '
      + 'PUT /api/attendance/leave-types/:id]. Extra pairs [GET /api/attendance/settings].',
    ])
  }, HEAVY)

  it('rejects reporting a POST alias whose registration no longer forwards the PUT handler', () => {
    const forwarded = "('POST', path + '/update', handler)"
    expect(indexText).toContain(forwarded)
    const changed = indexText.replace(forwarded, "('POST', path + '/update', otherHandler)")
    expect(evaluateCommitted({ [IX]: changed }).problems).toEqual([
      `AOI-3 admin config resolver route set changed. Missing pairs [${aliases.join(', ')}]. Extra pairs [].`,
    ])
  }, HEAVY)

  it.each([
    ['conditional forwarding', `    if (path !== '/api/attendance/leave-types/:id') {
      ${registration.trimStart()}'POST', path + '/update', handler)
    }`],
    ['handler reassignment', `    if (path === '/api/attendance/overtime-rules/:id') {
      handler = async (_req, res) => res.json({ ok: true, data: null })
    }
${registration}'POST', path + '/update', handler)`],
  ])('rejects crediting the POST alias after %s', (_mutation, replacement) => {
    const forwarded = `${registration}'POST', path + '/update', handler)`
    expect(indexText).toContain(forwarded)
    expect(evaluateCommitted({ [IX]: indexText.replace(forwarded, replacement) }).problems).toEqual([
      `AOI-3 admin config resolver route set changed. Missing pairs [${aliases.join(', ')}]. Extra pairs [].`,
    ])
  }, HEAVY)

  it('rejects crediting the update helper when a later declaration overrides it', () => {
    const register = registration.trimStart()
    const overwritten = appendIx(
      'function addAttendanceIdUpdateRoute(context, method, path, handler) {',
      `  ${register}method, path, handler)`,
      "  if (method === 'PUT' && typeof path === 'string' && path.endsWith('/:id') && path !== '/api/attendance/leave-types/:id') {",
      `    ${register}'POST', path + '/update', handler)`,
      '  }',
      '}',
    )
    const mounts = [...aliases, ...aliases.map(path => path.replace('POST', 'PUT').replace(/\/update$/, ''))]
    expect(evaluateCommitted(overwritten).problems).toEqual([
      `AOI-3 admin config resolver route set changed. Missing pairs [${mounts.join(', ')}]. Extra pairs [].`,
    ])
  }, HEAVY)
})

describe('AOI ratchet I1(a): the plugin file set is git ls-files plus require/import targets', () => {
  it('the listed plugin files are exactly the tracked files of the plugin; scripts are scanned in their groups, JSON is checked', () => {
    const tracked = execFileSync('git', ['ls-files', '--', 'plugins/plugin-attendance'], { cwd: repoRoot, encoding: 'utf8', env: cleanEnv() })
      .split('\n').filter((rel) => rel !== '').sort()
    expect(tracked.filter((rel) => !/\.(?:c|m)?js$/.test(rel)), 'non-script files exist, so this test checks more than the script filter').not.toEqual([])
    expect(ratchet.listPluginFiles(repoRoot)).toEqual(tracked)
    const groups = ['ix', 'lib', 'rest'].map((group) => ratchet.pluginGroupFiles(repoRoot, group, [], pins.tokens))
    expect(groups.flat().sort()).toEqual(tracked.filter((rel) => /\.(?:c|m)?js$/.test(rel)))
    expect(groups[2]).toContain('plugins/plugin-attendance/engine/index.cjs')
  }, HEAVY)

  it('a .js or .mjs helper inside the plugin is scanned like a .cjs one', () => {
    const { problems } = evaluateOverlay({
      'plugins/plugin-attendance/lib/helper.js': 'module.exports = (req) => req.query?.orgId\n',
      'plugins/plugin-attendance/engine/helper.mjs': "export const pick = (req) => req.body['orgId']\n",
    })
    expect(problems).toEqual([
      rise('lib', 'plugin', 'req.query.orgId'), // `.` accepts an optional link
      rise('lib', 'plugin', 'req.query?.orgId'),
      rise('lib', 'plugin', 'query?.orgId'),
      rise('lib', 'plugin', 'query.orgId'),
      rise('lib', 'forms', 'request-org-member'),
      rise('rest', 'plugin', 'body.orgId'), // an element access with a literal key is a member read
      rise('rest', 'forms', 'request-org-member'),
      sealRise('lib', 'query?.orgId'),
      sealRise('rest', 'body.orgId'),
    ])
  }, HEAVY)

  it('a read in engine/ moves plugin.rest and seal.goes.rest', () => {
    const { problems } = evaluateOverlay({ 'plugins/plugin-attendance/engine/index.cjs': `${engineText}\nconst injected = req.body?.orgId\n` })
    expect(problems).toEqual([
      rise('rest', 'plugin', 'req.body?.orgId'),
      rise('rest', 'plugin', 'body?.orgId'),
      rise('rest', 'plugin', 'body.orgId'),
      rise('rest', 'forms', 'request-org-member'),
      sealRise('rest', 'body?.orgId'),
    ])
  }, HEAVY)

  it('I1(f) a required .inc file is parsed and counted in its group', () => {
    const { problems } = evaluateOverlay({
      'plugins/plugin-attendance/lib/aoi-probe.inc': 'module.exports = (req) => req.params.orgId\n',
      [IX]: `${indexText}\nconst aoiProbePick = require('./lib/aoi-probe.inc')\n`,
    })
    expect(problems).toEqual([rise('lib', 'forms', 'request-org-member')])
  }, HEAVY)

  it('a target outside the plugin directory is scanned and counted in rest; targets are followed transitively', () => {
    const { problems } = evaluateOverlay({
      'tools/aoi-probe/outside.cjs': "module.exports = require('./deeper.cjs')\n",
      'tools/aoi-probe/deeper.cjs': 'module.exports = (req) => getOrgId(req)\n',
      [IX]: `${indexText}\nconst aoiOutside = require('../../tools/aoi-probe/outside.cjs')\n`,
    })
    expect(problems).toEqual([
      rise('rest', 'plugin', 'getOrgId('),
      rise('rest', 'plugin', 'getOrgId'),
      rise('rest', 'forms', 'helper-call'),
      sealRise('rest', 'getOrgId'),
    ])
  }, HEAVY)

  it('I1(f) a force-added file under a nested node_modules is scanned (an overlay path counts as tracked)', () => {
    const { problems } = evaluateOverlay({ 'plugins/plugin-attendance/lib/node_modules/aoi-probe/index.cjs': 'module.exports = (req) => req.query.orgId\n' })
    expect(problems).toEqual([
      rise('lib', 'plugin', 'req.query.orgId'),
      rise('lib', 'plugin', 'query.orgId'),
      rise('lib', 'forms', 'request-org-member'),
      sealRise('lib', 'query.orgId'),
    ])
  }, HEAVY)

  it('a test-named file inside the plugin is scanned too; only a waived exclusion leaves the scan', () => {
    const overlay = { 'plugins/plugin-attendance/lib/helper.test.cjs': 'const id = req.query.orgId\n' }
    expect(evaluateOverlay(overlay).problems).toContain(rise('lib', 'plugin', 'req.query.orgId'))
    const excluded = { ...clone(pins), exclusions: ['plugins/plugin-attendance/lib/helper.test.cjs'] }
    expect(evaluateOverlay(overlay, excluded).problems).toEqual(['path joined the scan exclusions: plugins/plugin-attendance/lib/helper.test.cjs'])
    excluded.waivers = [{ cell: 'exclusions|plugins/plugin-attendance/lib/helper.test.cjs', from: 'absent', to: 'present', lines: ['n/a'], reason: 'reviewed: test helper' }]
    expect(evaluateOverlay(overlay, excluded).problems).toEqual([])
  }, HEAVY)

  it('real git: a force-added nested node_modules file is listed, an untracked file is not, and a tracked symbolic link or submodule fails closed', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'aoi-ratchet-git-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: tempRoot, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      const plugin = path.join(tempRoot, 'plugins', 'plugin-attendance')
      mkdirSync(path.join(plugin, 'lib', 'node_modules', 'dep'), { recursive: true })
      writeFileSync(path.join(tempRoot, '.gitignore'), 'node_modules/\n')
      writeFileSync(path.join(plugin, 'index.cjs'), '\n')
      writeFileSync(path.join(plugin, 'lib', 'a.cjs'), '\n')
      writeFileSync(path.join(plugin, 'lib', 'untracked.cjs'), '\n')
      writeFileSync(path.join(plugin, 'lib', 'node_modules', 'dep', 'index.cjs'), '\n')
      git('init', '-q')
      git('add', '.gitignore', 'plugins/plugin-attendance/index.cjs', 'plugins/plugin-attendance/lib/a.cjs')
      git('add', '-f', 'plugins/plugin-attendance/lib/node_modules/dep/index.cjs')
      expect(ratchet.listPluginFiles(tempRoot)).toEqual([
        'plugins/plugin-attendance/index.cjs',
        'plugins/plugin-attendance/lib/a.cjs',
        'plugins/plugin-attendance/lib/node_modules/dep/index.cjs',
      ])
      const blob = git('hash-object', '-w', path.join(plugin, 'index.cjs')).trim()
      git('update-index', '--add', '--cacheinfo', `120000,${blob},plugins/plugin-attendance/lib/linked`)
      expect(() => ratchet.listPluginFiles(tempRoot)).toThrow(/symbolic link/)
      git('update-index', '--force-remove', 'plugins/plugin-attendance/lib/linked')
      expect(ratchet.listPluginFiles(tempRoot)).toHaveLength(3)
      git('update-index', '--add', '--cacheinfo', `160000,${blob},plugins/plugin-attendance/lib/sub`)
      expect(() => ratchet.listPluginFiles(tempRoot)).toThrow(/^AOI ratchet refuses a submodule inside a scan root: plugins\/plugin-attendance\/lib\/sub$/)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('outside a git work tree the file list fails closed', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'aoi-ratchet-nogit-'))
    const ceiling = process.env.GIT_CEILING_DIRECTORIES
    try {
      mkdirSync(path.join(tempRoot, 'plugins', 'plugin-attendance'), { recursive: true })
      // Keeps git from finding a repository above the temp folder.
      process.env.GIT_CEILING_DIRECTORIES = path.dirname(tempRoot)
      expect(() => ratchet.listPluginFiles(tempRoot)).toThrow(/git ls-files failed; failing closed/)
    } finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
      else process.env.GIT_CEILING_DIRECTORIES = ceiling
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('the fixtures sit outside every scan root and are never scanned', () => {
    for (const root of [ratchet.PLUGIN_DIR, ratchet.CORE_SRC_DIR]) expect(`${FIXTURE_DIR}/`.startsWith(`${root}/`)).toBe(false)
    const scanned = [...ratchet.listPluginFiles(repoRoot), ...ratchet.listCoreFiles(repoRoot)]
    expect(scanned.filter((rel: string) => rel.includes('attendance-org-isolation-ratchet'))).toEqual([])
  })
})

describe('AOI ratchet I1(a): fail closed', () => {
  const failsClosed = (overlay: Record<string, string | null>, pattern: RegExp) => {
    expect(() => evaluateCommitted(overlay)).toThrow(pattern)
  }

  it('a parse diagnostic in a plugin script fails closed, naming the path and line only', () => {
    failsClosed({ 'plugins/plugin-attendance/lib/aoi-broken.cjs': 'const a = 1\nconst b = ;\n' },
      /^AOI ratchet: plugins\/plugin-attendance\/lib\/aoi-broken\.cjs has 1 parse diagnostic\(s\), the first TS\d+ at line 2; failing closed$/)
    for (const text of ['const a = 1 /* open\n', 'const t = `open\n', 'const t = `${ open\n', 'const a = 1)\n', '}\nconst b = 2\n', "const s = 'open\n"]) {
      failsClosed({ 'plugins/plugin-attendance/lib/aoi-broken.cjs': text }, /parse diagnostic/)
    }
  }, HEAVY)

  it('Annex B HTML-like comments fail closed in plugin scripts: `<!--` in code, and a line-start `-->` (a parse diagnostic)', () => {
    failsClosed({ 'plugins/plugin-attendance/lib/aoi-html.cjs': 'const a = 1 <!-- x\nconst b = req.query.orgId\n' }, /HTML-like comment opener \(<!--\) in code at line 1;/)
    failsClosed({ 'plugins/plugin-attendance/lib/aoi-html.cjs': 'const a = 1\n--> /*\nconst b = req.query.orgId\n// */\n' }, /parse diagnostic/)
    // In a string, a template, a regex, a comment, or with a space between `<` and `!--`, it is not an opener.
    for (const text of ['const s = "<!--"\n', 'const t = `a <!-- b`\n', 'const r = /<!--/\n', '// <!-- x\n', 'if (a < !--b) {}\n']) {
      expect(() => ratchet.analyzeText(text, { kind: 'js', label: 'aoi-html' })).not.toThrow()
    }
  }, HEAVY)

  it('TypeScript-only syntax inside a JavaScript plugin file is a parse diagnostic', () => {
    failsClosed({ 'plugins/plugin-attendance/lib/aoi-ts.cjs': 'const a = (req.query as any).orgId\n' }, /parse diagnostic/)
  }, HEAVY)

  it('a parse diagnostic in a core discovery candidate fails closed', () => {
    failsClosed({ 'packages/core-backend/src/routes/aoi-broken.ts': '// attendance_records\nexport const x: = 1\n' }, /aoi-broken\.ts has \d+ parse diagnostic/)
  }, HEAVY)

  it('a relative or absolute require/import target that is not a tracked file fails closed', () => {
    failsClosed(appendIx("const missing = require('./lib/aoi-not-there.inc')"), /index\.cjs:\d+ requires a relative or absolute target that is not a tracked file; failing closed/)
    failsClosed({ 'plugins/plugin-attendance/lib/aoi-esm.mjs': "import x from '../engine/aoi-not-there.mjs'\nexport default x\n" }, /not a tracked file/)
    failsClosed(appendIx("const abs = require('/aoi/not/there.cjs')"), /not a tracked file/)
  }, HEAVY)

  it('a non-literal require or dynamic import fails closed', () => {
    failsClosed(appendIx('const name = "./lib/x.cjs"', 'const dyn = require(name)'), /requires or imports a non-literal target; failing closed/)
    failsClosed(appendIx('const dyn2 = import(`./lib/${name}`)'), /non-literal target/)
    failsClosed(appendIx('const dyn3 = module.require(name)'), /non-literal target/)
  }, HEAVY)

  it('a binary addon target cannot be parsed and fails closed', () => {
    failsClosed({ 'plugins/plugin-attendance/lib/aoi.node': 'binary', [IX]: `${indexText}\nconst addon = require('./lib/aoi.node')\n` }, /binary addon/)
  }, HEAVY)

  it('a tracked plugin file of an unknown kind fails closed until it is required or excluded with a waiver', () => {
    failsClosed({ 'plugins/plugin-attendance/engine/org.txt': 'module.exports = (req) => getOrgId(req)\n' }, /engine\/org\.txt is tracked inside the plugin but is neither a script/)
    const excluded = { ...clone(pins), exclusions: ['plugins/plugin-attendance/engine/org.txt'] }
    const source = ratchet.createSource(repoRoot, { 'plugins/plugin-attendance/engine/org.txt': 'module.exports = (req) => getOrgId(req)\n' })
    expect(ratchet.evaluate({ source, headPins: excluded, base: { status: 'present', pins } }).problems).toEqual(['path joined the scan exclusions: plugins/plugin-attendance/engine/org.txt'])
  }, HEAVY)

  it('a tracked JSON file in the plugin that does not parse fails closed; a JSON require target is checked and counts nothing', () => {
    failsClosed({ 'plugins/plugin-attendance/plugin.json': '{ "name": ' }, /plugin\.json is JSON inside the plugin scan and does not parse/)
    const { problems } = evaluateOverlay({
      'plugins/plugin-attendance/lib/aoi-probe.json': '{ "orgId": "req.query.orgId" }\n',
      [IX]: `${indexText}\nconst aoiJson = require('./lib/aoi-probe.json')\n`,
    })
    expect(problems).toEqual([])
  }, HEAVY)

  it('typescript failing to load fails closed with a values-free message', () => {
    expect(() => ratchet.loadTypeScript(() => { throw new Error('Cannot find module') })).toThrow(
      /^AOI ratchet: the typescript package cannot be loaded \(install the root devDependencies with pnpm install --frozen-lockfile\); failing closed$/)
    expect(() => ratchet.loadTypeScript(() => ({}))).toThrow(/typescript package cannot be loaded/)
  })

  it('CLI: run where typescript cannot be resolved, the command exits 1 with the fail-closed message', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'aoi-ratchet-nots-'))
    try {
      const copy = path.join(tempDir, 'attendance-org-isolation-ratchet.mjs')
      copyFileSync(scriptPath, copy)
      let status = 0
      let stderr = ''
      const env = { ...cleanEnv() }
      delete env.NODE_PATH
      try {
        // `measure` reaches the parser without a merge base (compare reaches it after reading the base pins).
        execFileSync(process.execPath, [copy, 'measure'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        status = (error as { status: number }).status
        stderr = String((error as { stderr: Buffer }).stderr)
      }
      expect(status).toBe(1)
      expect(stderr).toContain('the typescript package cannot be loaded')
      expect(stderr).toContain('failing closed')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, HEAVY)
})

describe('AOI ratchet I1(f): positive controls, each through the full compare path', () => {
  it('req.params.orgId', () => {
    expect(evaluateOverlay(appendIx('const aoiProbe = req.params.orgId')).problems).toEqual([rise('ix', 'forms', 'request-org-member')])
  }, HEAVY)

  it('req.query.filter.orgId', () => {
    expect(evaluateOverlay(appendIx('const aoiProbe = req.query.filter.orgId')).problems).toEqual([rise('ix', 'forms', 'request-org-member')])
  }, HEAVY)

  it('req.body.scope.orgId', () => {
    expect(evaluateOverlay(appendIx('const aoiProbe = req.body.scope.orgId')).problems).toEqual([rise('ix', 'forms', 'request-org-member')])
  }, HEAVY)

  it('multi-line nested destructuring with a second sub-pattern after orgId', () => {
    const lines = ['const {', '  body: {', '    orgId,', '  },', '  query: {', '    page,', '  },', '} = req']
    expect(evaluateOverlay(appendIx(...lines)).problems).toEqual([rise('ix', 'forms', 'request-org-binding')])
  }, HEAVY)

  it('nested destructuring with orgId on its own line and both closing braces on the `=` line', () => {
    expect(evaluateOverlay(appendIx('const {', '  body: {', '    orgId', '  } } = req')).problems).toEqual([rise('ix', 'forms', 'request-org-binding')])
  }, HEAVY)

  it('`= req.query` on the next line', () => {
    expect(evaluateOverlay(appendIx('const { orgId }', '  = req.query')).problems).toEqual([rise('ix', 'forms', 'request-org-binding')])
  }, HEAVY)

  it('`(req.query` followed by `|| {}).orgId` on the next line', () => {
    expect(evaluateOverlay(appendIx('const aoiProbe = (req.query', '  || {}).orgId')).problems).toEqual([rise('ix', 'forms', 'request-org-member')])
  }, HEAVY)

  const launderedRead = [rise('ix', 'plugin', 'req.query.orgId'), rise('ix', 'plugin', 'query.orgId'), rise('ix', 'forms', 'request-org-member'), sealRise('ix', 'query.orgId')]
  it('regex-literal laundering [.../[//]/.exec(p), req.query.orgId][1]', () => {
    expect(evaluateOverlay(appendIx('const aoiProbe = [.../[//]/.exec(p), req.query.orgId][1]')).problems).toEqual(launderedRead)
  }, HEAVY)

  it('regex-literal laundering, block-comment variant [.../[/*]/.exec(p), req.query.orgId][1] // */', () => {
    expect(evaluateOverlay(appendIx('const aoiProbe = [.../[/*]/.exec(p), req.query.orgId][1] // */')).problems).toEqual(launderedRead)
  }, HEAVY)

  it('Annex B laundering: `x <!-- /*` hides the next line from the parser but not from Node, so compare fails closed', () => {
    // Node reads `<!--` as a line comment, so line 2 runs; TypeScript reads `x < !--y` with a block
    // comment over line 2, which would count nothing.
    expect(() => evaluateCommitted(appendIx('x <!-- /*', 'const aoiProbe = req.query.orgId', '// */ y')))
      .toThrow(/^AOI ratchet: plugins\/plugin-attendance\/index\.cjs has an HTML-like comment opener \(<!--\) in code at line \d+; Node reads it as a line comment and this parser does not; failing closed$/)
  }, HEAVY)

  it('helper-comment-to-call trade: a helper named in a comment at the base and called at HEAD', () => {
    const problems = tradeProblems(appendIx('foo() // resolveAttendanceRecordReadIdentity(req)'), appendIx('foo(); resolveAttendanceRecordReadIdentity(req)'))
    expect(problems).toEqual([rise('ix', 'plugin', 'resolveAttendanceRecordReadIdentity'), rise('ix', 'forms', 'helper-call')])
  }, HEAVY)

  it('a second read appended to a line that already holds one is counted (cells count occurrences)', () => {
    const lines = indexText.split('\n')
    const at = lines.findIndex((line) => line.trim() === "orgId: typeof req.query.orgId === 'string' ? req.query.orgId : undefined,")
    expect(at).toBeGreaterThan(0)
    lines[at] = lines[at].replace('req.query.orgId : undefined', 'req.query.orgId || req.params.orgId : undefined')
    expect(evaluateOverlay({ [IX]: lines.join('\n') }).problems).toEqual([rise('ix', 'forms', 'request-org-member')])
  }, HEAVY)

  it('TypeScript look-through in a core file: `as`, `!`, `satisfies` and a type assertion; the file joins discovery', () => {
    const lines = [
      '// reads attendance_records',
      'export const a = (req: any) => (req.query as any).orgId',
      'export const b = (req: any) => req.body!.orgId',
      'export const c = (req: any) => (req.params satisfies object as any).orgId',
      'export const d = (req: any) => (<any>req.body).tenantId',
      'export const e = (req: any) => { const { orgId } = req.query as { orgId?: string }; return orgId }',
      "export const f = (req: any) => req.get('X-Org-Id')",
    ]
    const { problems } = evaluateOverlay({ 'packages/core-backend/src/routes/aoi-probe.ts': `${lines.join('\n')}\n` })
    expect(problems).toEqual([
      'core file joined the discovery set: routes/aoi-probe.ts',
      'cell rose 0 -> 1: core|routes/aoi-probe.ts|x-org-id',
      'cell rose 0 -> 1: core|routes/aoi-probe.ts|body.orgId',
      'cell rose 0 -> 1: core|routes/aoi-probe.ts|query.orgId',
      'cell rose 0 -> 4: coreForms|routes/aoi-probe.ts|request-org-member',
      'cell rose 0 -> 1: coreForms|routes/aoi-probe.ts|request-org-binding',
      'cell rose 0 -> 1: coreForms|routes/aoi-probe.ts|org-header-read',
    ])
  }, HEAVY)
})

describe('AOI ratchet J2, J7 (round 4): request-shaped at any depth, and through && and angle-bracket assertions', () => {
  it('J2: req, 65 `.x` links, then .organizationId is a request read (no depth cutoff); so is a chain of 1000 links', () => {
    for (const links of [65, 1000]) {
      expect(evaluateOverlay(appendIx(`const aoiProbe = req${'.x'.repeat(links)}.organizationId`)).problems, `${links} links`).toEqual([rise('ix', 'forms', 'request-org-member')])
    }
  }, HEAVY)

  it('J2: a receiver nested 100 levels deep in ||, ??, && and ?: is still request-shaped', () => {
    let receiver = 'req.query'
    for (let level = 0; level < 100; level += 1) {
      receiver = [`(a${level} || ${receiver})`, `(b${level} ?? ${receiver})`, `(c${level} && ${receiver})`, `(d${level} ? e${level} : ${receiver})`][level % 4]
    }
    expect(evaluateOverlay(appendIx(`const aoiProbe = ${receiver}.orgId`)).problems).toEqual([rise('ix', 'forms', 'request-org-member')])
  }, HEAVY)

  it('J7: (req.query && req.query.filter || {}).orgId', () => {
    expect(evaluateOverlay(appendIx('const aoiProbe = (req.query && req.query.filter || {}).orgId')).problems).toEqual([rise('ix', 'forms', 'request-org-member')])
  }, HEAVY)

  it('J7: const { orgId } = req.body && req.body.scope', () => {
    expect(evaluateOverlay(appendIx('const { orgId } = req.body && req.body.scope')).problems).toEqual([rise('ix', 'forms', 'request-org-binding')])
  }, HEAVY)

  it('J7: (<any>req.query).orgId in a core TypeScript file (an angle-bracket type assertion; in a plugin script it is a parse diagnostic)', () => {
    const { problems } = evaluateOverlay({ 'packages/core-backend/src/routes/aoi-probe.ts': '// reads attendance_records\nexport const a = (req: any) => (<any>req.query).orgId\n' })
    expect(problems).toEqual([
      'core file joined the discovery set: routes/aoi-probe.ts',
      'cell rose 0 -> 1: core|routes/aoi-probe.ts|query.orgId',
      'cell rose 0 -> 1: coreForms|routes/aoi-probe.ts|request-org-member',
    ])
  }, HEAVY)
})

describe('AOI ratchet J4 (round 4): a target that is not a .js, .cjs or .mjs file must compile as Node loads it', () => {
  const INC = 'plugins/plugin-attendance/lib/aoi-probe.inc'
  const ESM = 'plugins/plugin-attendance/lib/aoi-esm.mjs'
  const requireInc = (text: string) => ({ [INC]: text, [IX]: `${indexText}\nconst aoiProbePick = require('./lib/aoi-probe.inc')\n` })
  const importInc = (text: string) => ({ [INC]: text, [ESM]: "import pick from './aoi-probe.inc'\nexport default pick\n" })
  const notCommonJs = /^AOI ratchet: plugins\/plugin-attendance\/lib\/aoi-probe\.inc does not compile as a CommonJS module under Node \(line 1\); failing closed$/
  const unknownExtension = /^AOI ratchet: plugins\/plugin-attendance\/lib\/aoi-esm\.mjs:1 imports plugins\/plugin-attendance\/lib\/aoi-probe\.inc, which is not a \.js, \.cjs, \.mjs or JSON file \(Node's ES module loader refuses an unknown extension: ERR_UNKNOWN_FILE_EXTENSION\); failing closed$/

  it('Codex witness: a required .inc holding `const draft;` parses for TypeScript, not for Node, and fails closed', () => {
    expect(() => ratchet.analyzeText('const draft;\n', { kind: 'js', label: 'aoi-draft' })).not.toThrow()
    expect(() => evaluateCommitted(requireInc('const draft;\nmodule.exports = (req) => req.params.orgId\n'))).toThrow(notCommonJs)
  }, HEAVY)

  it('the CommonJS check compiles what Node compiles, without running it: a hashbang line passes, ESM syntax does not', () => {
    const marker = 'aoiJ4ProbeRan'
    expect(evaluateOverlay(requireInc(`#!/usr/bin/env node\nglobalThis.${marker} = 1\nmodule.exports = (req) => req.params.orgId\n`)).problems).toEqual([rise('lib', 'forms', 'request-org-member')])
    expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined()
    expect(() => evaluateCommitted(requireInc('export default (req) => req.params.orgId\n'))).toThrow(notCommonJs)
  }, HEAVY)

  it("an imported .inc fails closed whatever its text: Node's ES module loader refuses an unknown extension (format ruling, round-4 close)", () => {
    for (const text of ['export default (req) => req.params.orgId\n', 'const draft;\nexport default 1\n']) {
      expect(() => evaluateCommitted(importInc(text))).toThrow(unknownExtension)
    }
  }, HEAVY)

  it('a required .inc is CommonJS (valid sloppy script passes); imported as well, it fails closed, and no second format is checked', () => {
    const text = 'var aoiProbe = 1\ndelete aoiProbe\nmodule.exports = (req) => req.params.orgId\n'
    expect(evaluateOverlay(requireInc(text)).problems).toEqual([rise('lib', 'forms', 'request-org-member')])
    expect(() => evaluateCommitted({ ...requireInc(text), ...importInc(text) })).toThrow(unknownExtension)
  }, HEAVY)
})

describe('AOI ratchet J4 widened (round-4 close): every scanned file is compiled as Node compiles it', () => {
  const PROBE = 'plugins/plugin-attendance/lib/aoi-probe-w.cjs'
  const ESM = 'plugins/plugin-attendance/lib/aoi-esm.mjs'
  const escaped = (rel: string) => rel.replace(/[.]/g, '\\.')
  const notCommonJs = (rel: string, line: number) => new RegExp(`^AOI ratchet: ${escaped(rel)} does not compile as a CommonJS module under Node \\(line ${line}\\); failing closed$`)
  const notModule = (rel: string, line: number) => new RegExp(`^AOI ratchet: ${escaped(rel)} does not parse as an ES module under Node \\(node --check, line ${line}\\); failing closed$`)
  // What compare throws for the overlay (the committed pins as HEAD and base), or 'no throw'.
  const thrown = (overlay: Record<string, string | null>) => {
    try {
      evaluateCommitted(overlay)
    } catch (error) {
      return String((error as Error).message)
    }
    return 'no throw'
  }

  it('witness: a .cjs plugin file holding `const draft;` (TypeScript parses it, Node does not) fails closed, naming path, grammar and line only', () => {
    expect(() => ratchet.analyzeText('const draft;\n', { kind: 'js', label: 'aoi-draft' })).not.toThrow()
    const message = thrown({ [PROBE]: 'const draft;\nmodule.exports = (req) => req.params.orgId\n' })
    expect(message).toMatch(notCommonJs(PROBE, 1))
    expect(message).not.toMatch(/draft|initializer/i)
  }, HEAVY)

  it('a .js plugin file compiles as CommonJS; a .mjs plugin file is checked as an ES module, never as CommonJS', () => {
    const JS = 'plugins/plugin-attendance/lib/aoi-probe-w.js'
    expect(thrown({ [JS]: 'module.exports = 1\nconst draft;\n' })).toMatch(notCommonJs(JS, 2))
    expect(thrown({ [ESM]: 'export default 1\nconst draft;\n' })).toMatch(notModule(ESM, 2))
    expect(evaluateOverlay({ [ESM]: 'export const pick = (req) => req.params.orgId\n' }).problems).toEqual([rise('lib', 'forms', 'request-org-member')])
  }, HEAVY)

  it("the real index.cjs is compiled too: a redeclared top-level binding (an early error TypeScript's syntactic pass accepts) fails closed", () => {
    const text = `${indexText}\nconst crypto = 1\n`
    const line = text.split('\n').lastIndexOf('const crypto = 1') + 1
    expect(() => ratchet.analyzeText(text, { kind: 'js', label: IX })).not.toThrow()
    const message = thrown({ [IX]: text })
    expect(message).toMatch(notCommonJs(IX, line))
    expect(message).not.toMatch(/crypto|declared/i)
  }, HEAVY)

  it('a require target outside the plugin directory is compiled too: every file the scan parses is checked', () => {
    const OUT = 'tools/aoi-probe/draft-w.cjs'
    expect(thrown({ [OUT]: 'const draft;\nmodule.exports = 1\n', [IX]: `${indexText}\nconst aoiOut = require('../../tools/aoi-probe/draft-w.cjs')\n` })).toMatch(notCommonJs(OUT, 1))
  }, HEAVY)

  it('TypeScript diagnostics are reported first; a hashbang .cjs plugin file passes, and nothing is run', () => {
    expect(thrown({ [PROBE]: 'const draft;\nconst b = ;\n' })).toMatch(/^AOI ratchet: plugins\/plugin-attendance\/lib\/aoi-probe-w\.cjs has 1 parse diagnostic\(s\), the first TS\d+ at line 2; failing closed$/)
    const marker = 'aoiJ4wProbeRan'
    expect(evaluateOverlay({ [PROBE]: `#!/usr/bin/env node\nglobalThis.${marker} = 1\nmodule.exports = (req) => req.params.orgId\n` }).problems).toEqual([rise('lib', 'forms', 'request-org-member')])
    expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined()
  }, HEAVY)
})

describe('AOI ratchet J4 format (round-4 close): each scanned file is checked in the one format Node uses for it, whatever loads it', () => {
  const ESM = 'plugins/plugin-attendance/lib/aoi-esm.mjs'
  const SCOPE = 'plugins/plugin-attendance/lib/aoi-esm-scope'
  const moduleScope = { [`${SCOPE}/package.json`]: '{ "type": "module" }\n' }
  const requireFmt = { [IX]: `${indexText}\nconst aoiFmt = require('../../tools/aoi-fmt/x.js')\n` }
  // CommonJS compiles a top-level return (the module wrapper is a function body); an ES module does not.
  const topLevelReturn = 'const a = 1\nreturn\n'
  const escaped = (rel: string) => rel.replace(/[.]/g, '\\.')
  const notCommonJs = (rel: string, line: number) => new RegExp(`^AOI ratchet: ${escaped(rel)} does not compile as a CommonJS module under Node \\(line ${line}\\); failing closed$`)
  const notModule = (rel: string, line: number) => new RegExp(`^AOI ratchet: ${escaped(rel)} does not parse as an ES module under Node \\(node --check, line ${line}\\); failing closed$`)
  const thrown = (overlay: Record<string, string | null>) => {
    try {
      evaluateCommitted(overlay)
    } catch (error) {
      return String((error as Error).message)
    }
    return 'no throw'
  }

  it('Codex counterexample 1: an imported .cjs is CommonJS, as Node loads it, so `export default 1` fails closed (the specifier percent-encoded)', () => {
    expect(thrown({ 'plugins/plugin-attendance/lib/probe.mjs': "import '../../../tools/%70robe.cjs'\n", 'tools/probe.cjs': 'export default 1\n' })).toMatch(notCommonJs('tools/probe.cjs', 1))
  }, HEAVY)

  it('Codex counterexample 2: a tracked .js file under a package.json with "type": "module" is an ES module, so a top-level return fails closed', () => {
    const JS = `${SCOPE}/probe.js`
    expect(() => ratchet.analyzeText(topLevelReturn, { kind: 'js', label: JS })).not.toThrow()
    expect(thrown({ ...moduleScope, [JS]: topLevelReturn })).toMatch(notModule(JS, 2))
  }, HEAVY)

  it('an imported .cjs is checked as CommonJS only: a sloppy-mode .cjs passes, required or imported', () => {
    const OUT = 'tools/aoi-probe/sloppy-w.cjs'
    const text = 'var aoiProbe = 1\ndelete aoiProbe\nmodule.exports = 1\n'
    expect(evaluateOverlay({ [OUT]: text, [IX]: `${indexText}\nconst aoiSloppy = require('../../tools/aoi-probe/sloppy-w.cjs')\n` }).problems).toEqual([])
    expect(evaluateOverlay({ [OUT]: text, [ESM]: "import x from '../../../tools/aoi-probe/sloppy-w.cjs'\nexport default x\n" }).problems).toEqual([])
  }, HEAVY)

  it('.js follows the nearest package.json: the plugin sets no type (CommonJS), the repository root sets "module", and a nearer one without a type is CommonJS again', () => {
    expect(evaluateOverlay({ 'plugins/plugin-attendance/lib/aoi-probe-f.js': topLevelReturn }).problems).toEqual([])
    expect(thrown({ ...requireFmt, 'tools/aoi-fmt/x.js': topLevelReturn })).toMatch(notModule('tools/aoi-fmt/x.js', 2))
    expect(evaluateOverlay({ ...requireFmt, 'tools/aoi-fmt/package.json': '{ "name": "aoi-fmt" }\n', 'tools/aoi-fmt/x.js': topLevelReturn }).problems).toEqual([])
  }, HEAVY)

  it('.cjs and .mjs ignore the package type, and a package scope ends at a node_modules directory', () => {
    expect(evaluateOverlay({ ...moduleScope, [`${SCOPE}/x.cjs`]: topLevelReturn }).problems).toEqual([])
    expect(evaluateOverlay({ ...moduleScope, [`${SCOPE}/node_modules/dep/index.js`]: topLevelReturn }).problems).toEqual([])
    expect(thrown({ 'plugins/plugin-attendance/lib/aoi-probe-f.mjs': topLevelReturn })).toMatch(notModule('plugins/plugin-attendance/lib/aoi-probe-f.mjs', 2))
  }, HEAVY)

  it('the format table (moduleFormat): .cjs CommonJS, .mjs module, .js by its package scope, any other extension CommonJS', () => {
    const source = ratchet.createSource(repoRoot, {
      ...moduleScope,
      'tools/aoi-fmt/package.json': '{ "type": "commonjs" }\n',
      'tools/aoi-bad/package.json': '{ not json\n',
      'tools/aoi-null/package.json': 'null\n',
      'tools/aoi-arr/package.json': '[]\n',
      'tools/aoi-str/package.json': '"module"\n',
    })
    const table: Array<[string, string]> = [
      [IX, 'commonjs'], [`${SCOPE}/a.cjs`, 'commonjs'], [`${SCOPE}/a.js`, 'module'], [`${SCOPE}/a.mjs`, 'module'], [`${SCOPE}/a.inc`, 'commonjs'],
      [`${SCOPE}/node_modules/dep/a.js`, 'commonjs'], ['plugins/plugin-attendance/lib/a.js', 'commonjs'], ['tools/aoi-x/a.js', 'module'],
      ['tools/aoi-fmt/a.js', 'commonjs'], ['tools/aoi-fmt/a.mjs', 'module'], ['tools/aoi-bad/a.cjs', 'commonjs'], ['tools/aoi-null/a.cjs', 'commonjs'],
      ['tools/aoi-arr/a.js', 'commonjs'], ['tools/aoi-str/a.js', 'commonjs'],
    ]
    for (const [rel, format] of table) expect(ratchet.moduleFormat(source, rel), rel).toBe(format)
    expect(() => ratchet.moduleFormat(source, 'tools/aoi-bad/a.js')).toThrow(/^AOI ratchet: tools\/aoi-bad\/package\.json sets the module format of tools\/aoi-bad\/a\.js and does not parse; failing closed$/)
    expect(() => ratchet.moduleFormat(source, 'tools/aoi-null/a.js')).toThrow(/^AOI ratchet: tools\/aoi-null\/package\.json sets the module format of tools\/aoi-null\/a\.js and holds JSON null, on which Node's loaders throw a TypeError; failing closed$/)
  })

  it('a package.json that sets the format of a scanned .js file and does not parse fails closed', () => {
    expect(thrown({ ...requireFmt, 'tools/aoi-fmt/package.json': '{ not json\n', 'tools/aoi-fmt/x.js': 'module.exports = 1\n' }))
      .toMatch(/^AOI ratchet: tools\/aoi-fmt\/package\.json sets the module format of tools\/aoi-fmt\/x\.js and does not parse; failing closed$/)
  }, HEAVY)

  it('an extensionless import target fails closed too (stricter than Node 20, which loads it by its package scope)', () => {
    expect(thrown({ 'tools/aoi-probe/noext': 'module.exports = 1\n', [ESM]: "import x from '../../../tools/aoi-probe/noext'\nexport default x\n" }))
      .toMatch(/^AOI ratchet: plugins\/plugin-attendance\/lib\/aoi-esm\.mjs:1 imports tools\/aoi-probe\/noext, which is not a \.js, \.cjs, \.mjs or JSON file \(Node's ES module loader refuses an unknown extension: ERR_UNKNOWN_FILE_EXTENSION\); failing closed$/)
  }, HEAVY)
})

describe("AOI ratchet J5 (round 4): targets resolve by Node's own rules", () => {
  const ESM = 'plugins/plugin-attendance/lib/aoi-esm.mjs'
  const failsClosed = (overlay: Record<string, string | null>, pattern: RegExp) => expect(() => evaluateCommitted(overlay)).toThrow(pattern)
  const notTracked = /index\.cjs:\d+ requires a relative or absolute target that is not a tracked file; failing closed/
  const requireDir = { [IX]: `${indexText}\nconst aoiDir = require('../../tools/aoi-probe-dir')\n` }
  const probeDir = (main: string, files: Record<string, string>) => ({
    ...requireDir,
    'tools/aoi-probe-dir/package.json': `${JSON.stringify({ main })}\n`,
    'tools/aoi-probe-dir/index.js': 'module.exports = 1\n',
    ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`tools/aoi-probe-dir/${name}`, text])),
  })
  const putFiles = (root: string, files: Record<string, string>) => {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
      writeFileSync(path.join(root, rel), text)
    }
  }
  const tempRepo = (files: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), 'aoi-ratchet-resolve-'))
    putFiles(root, files)
    execFileSync('git', ['init', '-q'], { cwd: root, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    execFileSync('git', ['add', '.'], { cwd: root, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    return root
  }

  it("Codex witness: a directory require whose package.json main names an unparsable file fails closed (its index.js is not chosen)", () => {
    failsClosed(probeDir('entry.cjs', { 'entry.cjs': 'const broken = ;\n' }), /^AOI ratchet: tools\/aoi-probe-dir\/entry\.cjs has 1 parse diagnostic\(s\), the first TS\d+ at line 1; failing closed$/)
    // and when it parses, the main is what is scanned and counted
    expect(evaluateOverlay(probeDir('entry.cjs', { 'entry.cjs': 'module.exports = (req) => req.params.orgId\n' })).problems).toEqual([rise('rest', 'forms', 'request-org-member')])
  }, HEAVY)

  it("Node's index fallback for a main that does not resolve (DEP0128) fails closed: on Windows the same main can resolve", () => {
    failsClosed(probeDir('Entry.cjs', {}), notTracked)
    failsClosed({ ...probeDir('lib/entry.cjs', {}), 'tools/aoi-probe-dir/lib/entry.cjs': 'module.exports = 1\n', 'tools/aoi-probe-dir/package.json': '{ "main": "lib\\\\entry.cjs" }\n' }, notTracked)
  }, HEAVY)

  it('real files (createRequire, the CLI path): the directory witness fails closed, and so does a file Node would load that git does not track', () => {
    const root = tempRepo({
      'plugins/plugin-attendance/index.cjs': "module.exports = require('../../tools/aoi-dir')\n",
      'tools/aoi-dir/package.json': '{ "main": "entry.cjs" }\n',
      'tools/aoi-dir/index.js': 'module.exports = 1\n',
      'tools/aoi-dir/entry.cjs': 'const broken = ;\n',
      'plugins/plugin-attendance/lib/v.js': 'module.exports = 1\n',
    })
    try {
      expect(() => ratchet.scanPlugin(root)).toThrow(/^AOI ratchet: tools\/aoi-dir\/entry\.cjs has 1 parse diagnostic\(s\), the first TS\d+ at line 1; failing closed$/)
      // Node's first candidate for './lib/v' is the extensionless file, present but untracked: outside the scanned set.
      putFiles(root, { 'plugins/plugin-attendance/index.cjs': "module.exports = require('./lib/v')\n", 'plugins/plugin-attendance/lib/v': 'module.exports = 2\n' })
      expect(() => ratchet.scanPlugin(root)).toThrow(/index\.cjs:1 requires a relative or absolute target that is not a tracked file; failing closed/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fidelity: the CommonJS emulation that serves in-memory overlays equals createRequire on every real require target', () => {
    const source = ratchet.createSource(repoRoot)
    let compared = 0
    for (const rel of ratchet.scanPlugin(source, pins.exclusions ?? [], pins.tokens).keys()) {
      for (const { spec, kind } of ratchet.analyzeText(source.readText(rel), { kind: 'js', label: rel }).specifiers) {
        if (kind !== 'require' || spec === null || ratchet.targetForm(spec, kind) !== 'path') continue
        const byNode = ratchet.resolveWithNode(source, rel, spec)
        expect(byNode, `${rel} ${spec}`).not.toBeNull()
        expect(ratchet.resolveByEmulation(source, rel, spec), `${rel} ${spec}`).toBe(byNode)
        compared += 1
      }
    }
    expect(compared).toBeGreaterThan(0)
  }, HEAVY)

  it('fidelity on edge cases in a temporary git repository: Node and the emulation give the same file, or both fail closed', () => {
    const root = tempRepo({
      'p/index.cjs': '\n', 'p/package.json': '{ "main": "index.cjs" }\n', 'p/sub/a.js': '\n',
      'p/x': '\n', 'p/x.js': '\n', 'p/y.js': '\n', 'p/y.json': '{}\n', 'p/z.cjs': '\n', 'p/w.json': '{}\n',
      'p/d1/package.json': '{ "main": "entry.inc" }\n', 'p/d1/entry.inc': '\n', 'p/d1/index.js': '\n',
      'p/d2/package.json': '{ "main": "missing.cjs" }\n', 'p/d2/index.js': '\n',
      'p/d3/package.json': '{ "main": "sub" }\n', 'p/d3/sub/index.js': '\n',
      'p/d4/package.json': '{ "main": "lib/main" }\n', 'p/d4/lib/main.js': '\n',
      'p/d5/index.json': '{}\n',
      'p/d6/package.json': '{ "name": "d6" }\n', 'p/d6/index.js': '\n',
      'p/d7/package.json': '{ "main": "" }\n', 'p/d7/index.js': '\n',
      'p/d8/package.json': '{ "main": 42 }\n', 'p/d8/index.js': '\n',
      'p/d9/package.json': '{ not json\n', 'p/d9/index.js': '\n',
      'p/d10/package.json': '{ "main": "./entry" }\n', 'p/d10/entry.json': '{}\n',
      'p/d11/package.json': '{ "main": "../outside.js" }\n', 'p/outside.js': '\n',
      'p/d12.js': '\n', 'p/d12/index.js': '\n',
      'p/d13/index.cjs': '\n',
      'p/d14/package.json': '{ "main": "entry.cjs/" }\n', 'p/d14/entry.cjs': '\n', 'p/d14/index.js': '\n',
      'p/d15/package.json': '{ "main": "." }\n', 'p/d15/index.js': '\n',
      'p/d16/package.json': '[]\n', 'p/d16/index.js': '\n',
      'p/d17/package.json': '{ "main": "sub" }\n', 'p/d17/sub/package.json': '{ "main": "deep.js" }\n', 'p/d17/sub/deep.js': '\n', 'p/d17/sub/index.js': '\n',
      // A main spelled with a backslash (Node on Windows resolves lib/entry.cjs; elsewhere it falls back to
      // index.js) and an absolute main (beside an entry.cjs of that name): both refused by both resolvers.
      'p/d18/package.json': '{ "main": "lib\\\\entry.cjs" }\n', 'p/d18/lib/entry.cjs': '\n', 'p/d18/index.js': '\n',
      'p/d19/package.json': '{ "main": "/entry.cjs" }\n', 'p/d19/entry.cjs': '\n',
    })
    try {
      const source = ratchet.createSource(root)
      const cases: Array<[string, string, string | null]> = [
        ['p/index.cjs', './x', 'p/x'], ['p/index.cjs', './y', 'p/y.js'], ['p/index.cjs', './z', null],
        ['p/index.cjs', './w.json', 'p/w.json'], ['p/index.cjs', './w', 'p/w.json'],
        ['p/index.cjs', './d1', 'p/d1/entry.inc'], ['p/index.cjs', './d1/', 'p/d1/entry.inc'], ['p/index.cjs', './d1/.', 'p/d1/entry.inc'],
        ['p/index.cjs', './d2', null], // Node falls back to p/d2/index.js (DEP0128); the narrowing fails closed
        ['p/index.cjs', './d3', 'p/d3/sub/index.js'], ['p/index.cjs', './d3/sub/..', 'p/d3/sub/index.js'],
        ['p/index.cjs', './d4', 'p/d4/lib/main.js'], ['p/index.cjs', './d5', 'p/d5/index.json'],
        ['p/index.cjs', './d6', 'p/d6/index.js'], ['p/index.cjs', './d7', 'p/d7/index.js'], ['p/index.cjs', './d8', 'p/d8/index.js'],
        ['p/index.cjs', './d9', null], ['p/index.cjs', './d10', 'p/d10/entry.json'], ['p/index.cjs', './d11', 'p/outside.js'],
        ['p/index.cjs', './d12', 'p/d12.js'], ['p/index.cjs', './d13', null], ['p/index.cjs', './d14', 'p/d14/entry.cjs'],
        ['p/index.cjs', './d15', 'p/d15/index.js'], ['p/index.cjs', './d16', 'p/d16/index.js'], ['p/index.cjs', './d17', 'p/d17/sub/index.js'],
        ['p/index.cjs', './d18', null], ['p/index.cjs', './d19', null],
        ['p/index.cjs', './x/', null], ['p/index.cjs', './nope', null], ['p/index.cjs', '../p/y', 'p/y.js'],
        ['p/sub/a.js', '.', null], ['p/sub/a.js', './', null], ['p/sub/a.js', '..', 'p/index.cjs'], ['p/sub/a.js', '../d1', 'p/d1/entry.inc'],
      ]
      for (const [from, spec, expected] of cases) {
        expect(ratchet.resolveWithNode(source, from, spec), `node: ${from} ${spec}`).toBe(expected)
        expect(ratchet.resolveByEmulation(source, from, spec), `emulation: ${from} ${spec}`).toBe(expected)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a target spelled with a backslash, a drive letter, a URL scheme other than node: (or file: in a require), or a # package import fails closed', () => {
    const refused = /:\d+ requires or imports a target the scan does not resolve \(a backslash, a drive letter, a URL scheme other than node: or a file: URL in a require, or a # package import\); failing closed$/
    for (const spec of ['.\\\\lib\\\\aoi-x.cjs', 'C:/aoi/x.cjs', 'file:///aoi/x.cjs', 'data:text/javascript,1', '#aoi-probe']) {
      failsClosed(appendIx(`const aoiTarget = require('${spec}')`), refused)
    }
    failsClosed({ [ESM]: "import x from 'data:text/javascript,export default 1'\nexport default x\n" }, refused)
  }, HEAVY)

  it("an import target resolves as Node's ES module resolver does: a URL naming the exact file", () => {
    const target = { 'tools/aoi-probe/esm-target.mjs': 'export default (req) => req.params.orgId\n' }
    // percent-encoding and a query are URL syntax: the specifier names tools/aoi-probe/esm-target.mjs
    expect(evaluateOverlay({ ...target, [ESM]: "import x from '../../../tools/aoi-probe/esm%2Dtarget.mjs?v=1'\nexport default x\n" }).problems).toEqual([rise('rest', 'forms', 'request-org-member')])
    // no extension search and no directory index for an import (a require would find both)
    const importNotTracked = /aoi-esm\.mjs:1 requires a relative or absolute target that is not a tracked file; failing closed/
    failsClosed({ ...target, [ESM]: "import x from '../../../tools/aoi-probe/esm-target'\nexport default x\n" }, importNotTracked)
    failsClosed({ 'tools/aoi-probe/index.js': 'module.exports = 1\n', [ESM]: "import x from '../../../tools/aoi-probe'\nexport default x\n" }, importNotTracked)
  }, HEAVY)

  it('resolving through Node fails closed while this process has require extensions beyond the defaults', () => {
    const extensions = (Module as unknown as { _extensions: Record<string, unknown> })._extensions
    const source = ratchet.createSource(repoRoot)
    const first = ratchet.analyzeText(source.readText(IX), { kind: 'js', label: IX }).specifiers.find(({ spec }: { spec: string | null }) => spec?.startsWith('./'))
    expect(ratchet.resolveWithNode(source, IX, first.spec)).not.toBeNull()
    extensions['.aoi'] = extensions['.js']
    try {
      expect(() => ratchet.resolveWithNode(source, IX, first.spec)).toThrow(/^AOI ratchet: this process has require extensions beyond Node's defaults/)
    } finally {
      delete extensions['.aoi']
    }
  })
})

describe('AOI ratchet I1(c): negative controls (the residuals, comments and strings count nothing)', () => {
  it('the negative fixture counts no form and no plugin token', () => {
    const text = fixture('ast-negative.cjs.txt')
    for (const form of FORM_NAMES) expect(ratchet.countForm(text, form, pins.tokens), form).toBe(0)
    for (const token of pins.tokens.plugin) expect(ratchet.countToken(text, token), token).toBe(0)
  })

  it('appended to index.cjs, the negative fixture leaves compare clean (full path)', () => {
    expect(evaluateOverlay({ [IX]: `${indexText}\n${fixture('ast-negative.cjs.txt')}` }).problems).toEqual([])
  }, HEAVY)

  const residuals: Array<[string, string[]]> = [
    ['the request aliased first', ['const aoiAlias = req.body', 'const aoiR1 = aoiAlias.orgId', 'const { orgId: aoiR2 } = aoiAlias']],
    ['a helper return value', ['const aoiR3 = pick(req).orgId']],
    ['a spread', ['const aoiCopy = { ...req.body }', 'const aoiR4 = aoiCopy.orgId']],
    ['a computed key from a variable', ['const aoiR5 = req.body[aoiKey]', 'const { [aoiKey]: aoiR6 } = req.query']],
    ['parameter destructuring', ['function aoiR7({ orgId }) { return orgId }', 'const aoiR8 = ({ body: { orgId } }) => orgId']],
  ]
  for (const [label, lines] of residuals) {
    it(`residual: ${label} is not counted`, () => {
      expect(evaluateOverlay(appendIx('{', ...lines, '}')).problems).toEqual([])
    }, HEAVY)
  }

  const positives = [
    'req.params.orgId', 'req.query.filter.orgId', 'req.body.scope.orgId', 'parsed.data?.orgId',
    'const { body: { orgId }, query: { page } } = req', 'const { orgId } = req.query', '(req.query || {}).orgId',
    '[.../[//]/.exec(p), req.query.orgId][1]', "req.headers['x-org-id']", "req.get('X-Org-Id')", 'getOrgId(req)',
    'extractRequestedPunchOrgIdV1(req)', 'resolveAttendanceRecordReadIdentity(req)', 'input.attendanceOrgId',
  ]
  it('no positive form is counted inside a line comment, a block comment or a JSDoc block', () => {
    const lines = positives.flatMap((form) => [`// ${form}`, `/* ${form} */`, '/**', ` * ${form}`, ' */'])
    expect(evaluateOverlay(appendIx(...lines)).problems).toEqual([])
  }, HEAVY)

  it('no positive form is counted inside a string or a template', () => {
    const quote = (form: string) => JSON.stringify(form)
    const lines = positives.flatMap((form, i) => [
      `const aoiS${i} = ${quote(form)}`,
      `const aoiT${i} = \`${form.replace(/`/g, '')}\``,
      `const aoiU${i} = \`\${aoiS${i}} ${form.replace(/`/g, '')} \${aoiS${i}}\``,
    ])
    expect(evaluateOverlay(appendIx(...lines)).problems).toEqual([])
  }, HEAVY)

  it('a comment-only addition changes no cell at all (there are no comment cells in schema 4)', () => {
    const { headPins, problems } = evaluateOverlay(appendIx('foo() // getOrgId(req) is mentioned here', '// and getOrgId(req) here'))
    expect(problems).toEqual([])
    expect(headPins.plugin).toEqual(pins.plugin)
    expect(headPins.forms).toEqual(pins.forms)
  }, HEAVY)
})

describe('AOI ratchet I1(b): the forms on fixtures', () => {
  const expected: Record<string, Record<string, number>> = {
    'ast-positive.cjs.txt': { 'request-org-member': 14, 'request-org-binding': 8, 'org-header-read': 6, 'helper-call': 4, attendanceOrgId: 2 },
    // The round-2 fixtures, read by the round-3 forms:
    'bracket-orgId.positive.cjs.txt': { 'request-org-member': 4 },
    // 12 of 13: `= await` then a line break, outside an async function, is the identifier `await` and ASI
    // (ast-positive.cjs.txt holds the same spelling inside an async function, counted).
    'destructured-orgId.positive.cjs.txt': { 'request-org-binding': 12 },
    'parenthesized-request-orgId.positive.cjs.txt': { 'request-org-member': 7 },
    'x-org-id-any-case.positive.cjs.txt': { 'org-header-read': 3 },
    'x-tenant-id-any-case.positive.cjs.txt': { 'org-header-read': 2 },
    'attendanceOrgId.positive.cjs.txt': { 'request-org-member': 2, attendanceOrgId: 3 },
    'comments.cjs.txt': { 'helper-call': 4 }, // a, b, c and d: the calls in code; none of the commented ones
    'negative.cjs.txt': {},
    'ast-negative.cjs.txt': {},
  }
  for (const [name, counts] of Object.entries(expected)) {
    it(`${name}: ${JSON.stringify(counts)}`, () => {
      const text = fixture(name)
      const actual = Object.fromEntries(FORM_NAMES.map((form) => [form, ratchet.countForm(text, form, pins.tokens)]))
      expect(actual).toEqual(Object.fromEntries(FORM_NAMES.map((form) => [form, counts[form] ?? 0])))
    })
  }

  it('none of the round-2 form spellings is counted by the literal ADR tokens alone (each would add a read unseen)', () => {
    for (const name of ['bracket-orgId.positive.cjs.txt', 'destructured-orgId.positive.cjs.txt', 'attendanceOrgId.positive.cjs.txt', 'parenthesized-request-orgId.positive.cjs.txt']) {
      const text = fixture(name)
      expect(ADR_PLUGIN_TOKENS.filter((token) => ratchet.countLines(text, token) > 0), name).toEqual([])
    }
  })

  it('each form added to a plugin route moves its forms.ix cell', () => {
    const lines = [
      'const aoiA = req.query.filter.orgId',
      'const { orgId: aoiB } = parsed.data',
      "const aoiC = req.get('X-Tenant-Id')",
      'const aoiD = resolvePunchOrgIdV1(req)',
      'const aoiE = input.attendanceOrgId',
    ]
    const { problems } = evaluateOverlay(appendIx(...lines))
    expect(problems).toEqual([rise('ix', 'plugin', 'resolvePunchOrgIdV1'), rise('ix', 'plugin', 'x-tenant-id'), ...FORM_NAMES.map((form) => rise('ix', 'forms', form))])
  }, HEAVY)

  it('a new core file touching an attendance table with only a form spelling joins discovery', () => {
    const { problems } = evaluateOverlay({
      'packages/core-backend/src/routes/aoi-probe.ts': "// reads attendance_records\nexport const pick = (req: any) => req.params['organizationId']\n",
    })
    expect(problems).toEqual(['core file joined the discovery set: routes/aoi-probe.ts', 'cell rose 0 -> 1: coreForms|routes/aoi-probe.ts|request-org-member'])
  }, HEAVY)
})

describe('AOI ratchet: token meanings on the syntax tree', () => {
  const cases: Array<[string, string, number]> = [
    // identifiers containing it, and a literal equal to it in a structural position (J3); "getOrgId" as a value counts nothing
    ['getOrgId', 'const a = getOrgId(req); const targetOrgId = 1; const s = "getOrgId"; helpers["getOrgId"](req)', 3],
    ['getOrgId', 'const s = "call getOrgId(req)" // getOrgId', 0], // inside a longer string, inside a comment
    ['getOrgId(', 'getOrgId(req); x.getOrgId(req); getOrgId?.(req); function getOrgId(r) {}; getOrgId; const s = "getOrgId("', 4],
    ['req.query.orgId', 'a(req.query.orgId, req?.query?.orgId, req["query"]["orgId"], (req.query).orgId, xreq.query.orgIds)', 5],
    ['req.query.orgId', 'a(req.query.filter.orgId, request.query.orgId, req.query, "req.query.orgId")', 0],
    ['req.query?.orgId', 'a(req.query?.orgId, req?.query?.orgId, req.query.orgId)', 2],
    ['.data.orgId', 'a(parsed.data.orgId, parsed.data?.orgId, data.orgId, parsed.mydata.orgId)', 2],
    ['.tenantId', 'a(user.tenantId, user?.tenantId, tenantId, user.tenantIdentity)', 3],
    ["'default'", 'a(\'default\', "default", `default`, "defaults", `x ${y} default`)', 3],
    // in a structural position only (J3): a header getter, an element-access key, a destructuring key
    ['x-org-id', "a(req.get('x-org-id'), h['X-Org-Id'], 'x-org-id header', 'x-org-id'); const { [`X-ORG-ID`]: v } = h", 3],
    ['orgId ??', 'a(orgId ?? 1, user.orgId ?? 2, targetorgId ?? 3, orgId || 4, targetOrgId ?? 5)', 3], // a left name ending with orgId
  ]
  for (const [token, text, count] of cases) {
    it(`${token}: ${count} in ${text}`, () => {
      expect(ratchet.countToken(`${text}\n`, token)).toBe(count)
    })
  }
})

describe('AOI ratchet J3 (round 4): a whole-value string counts for a token only in a structural position', () => {
  const PROBE = 'plugins/plugin-attendance/lib/aoi-probe.cjs'
  const count = (text: string, token: string) => ratchet.countToken(`${text}\n`, token)

  it("Codex witness: adding only `void 'getOrgId'` to a plugin library changes no cell and no seal distance", () => {
    expect(evaluateOverlay({ [PROBE]: "void 'getOrgId'\n" }).problems).toEqual([])
  }, HEAVY)

  it('an inert string can no longer pay for a real call: trading it for getOrgId(req) raises the word cell and seal.goes too', () => {
    const problems = tradeProblems({ [PROBE]: "const label = 'getOrgId'\n" }, { [PROBE]: 'const label = getOrgId(req)\n' })
    expect(problems).toEqual([
      rise('lib', 'plugin', 'getOrgId('),
      rise('lib', 'plugin', 'getOrgId'),
      rise('lib', 'forms', 'helper-call'),
      sealRise('lib', 'getOrgId'),
    ])
  }, HEAVY)

  it('counted: a member key, an element-access key (through parentheses), a header getter argument, a destructuring property name', () => {
    expect(count("const h = { 'x-org-id': v }; class C { 'x-org-id' = 1 }", 'x-org-id')).toBe(2)
    expect(count("const v = req.headers['X-Org-Id']; const w = req.headers[('x-org-id')]", 'x-org-id')).toBe(2)
    expect(count("const v = req.get('x-org-id'); const w = req.header('X-ORG-ID'); const x = res.getHeader('x-org-id')", 'x-org-id')).toBe(3)
    expect(count("const { 'x-org-id': a } = req.headers; const { ['x-org-id']: b } = req.headers", 'x-org-id')).toBe(2)
    expect(count("helpers['getOrgId'](req); const o = { 'getOrgId': f }", 'getOrgId')).toBe(2)
  })

  it('not counted: a value, an argument of anything but a header getter, an array element, a comparison or a case label', () => {
    expect(count("void 'getOrgId'; const n = 'getOrgId'; f('getOrgId'); if (k === 'getOrgId') {}", 'getOrgId')).toBe(0)
    expect(count("const n = 'x-org-id'; ['x-org-id'].includes(h); res.setHeader('x-org-id', v); get('x-org-id'); switch (h) { case 'x-org-id': break }", 'x-org-id')).toBe(0)
  })

  it("the quoted default is unchanged: counted anywhere, as a whole value and inside text", () => {
    expect(count("void 'default'; const n = 'default'; const s = `org_id = 'default'`", "'default'")).toBe(3)
  })

  it('the attendanceOrgId spelling as a string counts only in a structural position too; as an identifier it always counts', () => {
    expect(ratchet.countForm("const a = 'attendanceOrgId'; f('attendanceOrgId')\n", 'attendanceOrgId', pins.tokens)).toBe(0)
    expect(ratchet.countForm("const a = row['attendanceOrgId']; const { 'attendanceOrgId': b } = row; const attendanceOrgId = 1\n", 'attendanceOrgId', pins.tokens)).toBe(3)
  })
})

describe('AOI ratchet J3 follow-up (round-4 close): the quoted global default, and org-header presence checks on a request', () => {
  const PROBE = 'plugins/plugin-attendance/lib/aoi-probe.cjs'
  const count = (text: string, token: string) => ratchet.countToken(`${text}\n`, token)
  const headerReads = (text: string) => ratchet.countForm(`${text}\n`, 'org-header-read', pins.tokens)

  it("`'global_default_rule'` is a quoted literal token, counted as `'default'` is: a literal type, a value, inside SQL and template text; not an identifier or an unquoted mention", () => {
    expect(ratchet.parseToken("'global_default_rule'")).toEqual({ kind: 'literal', value: 'global_default_rule' })
    const typed = ratchet.analyzeText("type K = 'org_default_rule' | 'global_default_rule'\nconst k: K = 'global_default_rule'\n", { kind: 'ts', tokens: ["'global_default_rule'"] })
    expect(typed.tokenHits.get("'global_default_rule'")).toEqual([1, 2])
    expect(count("const q = \"SELECT 1 WHERE ref_kind = 'global_default_rule'\"; const t = `${a} 'global_default_rule'`", "'global_default_rule'")).toBe(2)
    expect(count("const global_default_rule = 1; const s = 'kind global_default_rule' // 'global_default_rule'", "'global_default_rule'")).toBe(0)
  })

  it('AttendanceDecisionTrace.ts: the literal type and the value are counted again, pinned 2 under the quoted spelling', () => {
    const file = 'services/AttendanceDecisionTrace.ts'
    const text = readFileSync(path.join(repoRoot, ratchet.CORE_SRC_DIR, file), 'utf8').replace(/\r\n/g, '\n')
    const hits = ratchet.analyzeText(text, { kind: 'ts', label: file, tokens: ["'global_default_rule'"] }).tokenHits.get("'global_default_rule'")
    expect(hits.map((line: number) => text.split('\n')[line - 1].trim())).toEqual([
      "refKind: 'shift_assignment' | 'org_default_rule' | 'global_default_rule'",
      "refKind: 'global_default_rule',",
    ])
    expect(pins.tokens.core).toContain("'global_default_rule'")
    expect(pins.tokens.core).not.toContain('global_default_rule')
    expect(pins.core[file]).toEqual({ "'default'": 1, "'global_default_rule'": 2 })
  })

  it('a presence check of an org header on a request-shaped receiver counts in the header cell and in org-header-read, once each, any case', () => {
    const text = [
      "const a = 'x-org-id' in req.headers",
      "const b = Object.hasOwn(req.headers, 'X-Org-Id')",
      "const c = req.headers.hasOwnProperty('x-org-id')",
      "const d = Object.prototype.hasOwnProperty.call(headers, 'X-ORG-ID')",
      "const e = ('x-org-id') in (req.headers || {})",
    ].join('; ')
    expect(count(text, 'x-org-id')).toBe(5)
    expect(headerReads(text)).toBe(5)
  })

  it('not counted: a receiver that is not request-shaped, Reflect.has or a hasOwn other than Object.hasOwn (residuals), or a presence check of an org word or attendanceOrgId', () => {
    const text = [
      "const a = 'x-org-id' in allowList",
      "const b = Object.hasOwn(config, 'x-org-id')",
      "const c = config.hasOwnProperty('x-org-id')",
      "const d = Object.prototype.hasOwnProperty.call(config, 'x-org-id')",
      "const e = Reflect.has(req.headers, 'x-org-id')",
      "const f = util.hasOwn(req.headers, 'x-org-id')",
    ].join('; ')
    expect(count(text, 'x-org-id')).toBe(0)
    expect(headerReads(text)).toBe(0)
    expect(count("const a = 'getOrgId' in req; const b = Object.hasOwn(req.body, 'getOrgId')", 'getOrgId')).toBe(0)
    expect(ratchet.countForm("const a = 'orgId' in req.body; const b = Object.hasOwn(req.query, 'orgId')\n", 'request-org-member', pins.tokens)).toBe(0)
    expect(ratchet.countForm("const a = 'attendanceOrgId' in req.body\n", 'attendanceOrgId', pins.tokens)).toBe(0)
  })

  const presenceControls: Array<[string, string, string]> = [
    ['in', "module.exports = (req) => 'x-org-id' in req.headers\n", 'x-org-id'],
    ['Object.hasOwn', "module.exports = (req) => Object.hasOwn(req.headers, 'X-Tenant-Id')\n", 'x-tenant-id'],
    ['.hasOwnProperty', "module.exports = (req) => req.headers.hasOwnProperty('X-ORG-ID')\n", 'x-org-id'],
    ['.hasOwnProperty.call', "module.exports = (req) => Object.prototype.hasOwnProperty.call(req.headers, 'x-org-id')\n", 'x-org-id'],
  ]
  for (const [spelling, text, header] of presenceControls) {
    it(`positive control (${spelling}): a header presence check in a plugin library raises the header cell and org-header-read`, () => {
      expect(evaluateOverlay({ [PROBE]: text }).problems).toEqual([rise('lib', 'plugin', header), rise('lib', 'forms', 'org-header-read')])
    }, HEAVY)
  }

  it('positive control (core): a mixed-case header presence check joins discovery through the tree (the raw-text prefilter is case-sensitive)', () => {
    const text = "// reads attendance_records\nexport const has = (req: any) => 'X-Org-Id' in req.headers\n"
    expect(text.includes('x-org-id')).toBe(false)
    expect(evaluateOverlay({ 'packages/core-backend/src/routes/aoi-probe.ts': text }).problems).toEqual([
      'core file joined the discovery set: routes/aoi-probe.ts',
      'cell rose 0 -> 1: core|routes/aoi-probe.ts|x-org-id',
      'cell rose 0 -> 1: coreForms|routes/aoi-probe.ts|org-header-read',
    ])
  }, HEAVY)
})

describe('AOI ratchet: trades between comments and code', () => {
  // A `//` line that carries the token and nothing else of interest.
  const lineCommentWith = (lines: string[], has: (line: string) => boolean) =>
    lines.findIndex((line) => line.trim().startsWith('//') && has(line))

  it('O2 trade: deleting a comment mention and adding a real getOrgId(req) raises the code cells and seal.goes', () => {
    const problems = tradeProblems(appendIx('// getOrgId(req)'), appendIx('const tradedOrgId = getOrgId(req)'))
    expect(problems).toEqual([
      rise('ix', 'plugin', 'getOrgId('),
      rise('ix', 'plugin', 'getOrgId'),
      rise('ix', 'forms', 'helper-call'),
      sealRise('ix', 'getOrgId'),
    ])
  }, HEAVY)

  it('header trade: deleting an x-org-id comment and adding a real header read raises the literal cell and the form cell', () => {
    const lines = indexText.split('\n')
    const onlyHeader = (line: string) => [...ADR_PLUGIN_TOKENS, ...AOI0_HELPER_TOKENS, ...AOI8_TOKENS].filter((token) => line.includes(token)).join() === 'x-org-id'
    const commentIndex = lineCommentWith(lines, onlyHeader)
    expect(commentIndex).toBeGreaterThan(0)
    lines[commentIndex] = "        const tradedHeaderOrg = req.headers['x-org-id']"
    expect(evaluateOverlay({ [IX]: lines.join('\n') }).problems).toEqual([rise('ix', 'plugin', 'x-org-id'), rise('ix', 'forms', 'org-header-read')])
  }, HEAVY)

  it('R2.3 trade: rewording the extractRequestedPunchOrgIdV1 comment and adding a call in a new route is red', () => {
    const lines = indexText.split('\n')
    const commentIndex = lineCommentWith(lines, (line) => line.includes('extractRequestedPunchOrgIdV1'))
    expect(commentIndex).toBeGreaterThan(0)
    lines[commentIndex] = lines[commentIndex].replace('extractRequestedPunchOrgIdV1', 'the punch selector helper')
    lines.push("router.get('/api/attendance/aoi-probe', (req, res) => res.json({ named: extractRequestedPunchOrgIdV1(req) }))")
    expect(evaluateOverlay({ [IX]: lines.join('\n') }).problems).toEqual([rise('ix', 'plugin', 'extractRequestedPunchOrgIdV1'), rise('ix', 'forms', 'helper-call')])
  }, HEAVY)

  it('trailing-comment trade: `foo() // getOrgId(req)` -> `foo(); getOrgId(req)` raises the code cells', () => {
    const problems = tradeProblems(appendIx('foo() // getOrgId(req)'), appendIx('foo(); getOrgId(req)'))
    expect(problems).toEqual([rise('ix', 'plugin', 'getOrgId('), rise('ix', 'plugin', 'getOrgId'), rise('ix', 'forms', 'helper-call'), sealRise('ix', 'getOrgId')])
  }, HEAVY)

  it('`x /*` boundary trade: a mention on the line after `code /*` moved into code raises the code cells', () => {
    const problems = tradeProblems(
      { [IX]: `${indexText}\nlet aoiNote = 1 /* note\n * getOrgId(req)\n */\n` },
      { [IX]: `${indexText}\nlet aoiNote = 1 /* note */\ngetOrgId(req)\n\n` },
    )
    expect(problems).toEqual([rise('ix', 'plugin', 'getOrgId('), rise('ix', 'plugin', 'getOrgId'), rise('ix', 'forms', 'helper-call'), sealRise('ix', 'getOrgId')])
  }, HEAVY)

  it('the parser keeps strings, templates with ${} nesting and regex literals apart from comments (each line one call)', () => {
    const text = [
      "const u = 'http://host/' + getOrgId(req)",
      'const t = `a ${ b ? "//" : `${x}//` } ${getOrgId(req)}`',
      'const r = /\\/*/.test(s); getOrgId(req)',
      'if (ok) /[//]/.test(s); getOrgId(req)',
      'const d = a / b / getOrgId(req) // c',
      'const k = [/[/*]/, getOrgId(req)]',
      'const z = /[///]/.test(s) && getOrgId(req)',
      'const m = `line one /*',
      '${getOrgId(req)} */`',
      "const s = 'it\\'s // not a comment' + getOrgId(req)",
      'export default /[/*]/; export const pick = (req) => getOrgId(req) /* */',
      'const dead = () => class extends /[/*]/ {}; const live = (req) => getOrgId(req) /* */',
      'async function f(y) { for await (const x of y) /[/*]/.test(x); getOrgId(req) /* */ }',
      'const of = 4; const half = of / 2; const q = \'/\'; const w = \'//\'; getOrgId(req)',
      'foo() // a\rgetOrgId(req)',
      'foo() // b getOrgId(req)',
      '',
    ].join('\n')
    expect(ratchet.countForm(text.replace('export default', 'module.exports.x =').replace('export const pick', 'module.exports.pick'), 'helper-call', pins.tokens)).toBe(15)
  })

  it('a seal stays entry is checked against the enclosing function on the syntax tree, not function headers in comments', () => {
    const stay = pins.seal.stays.find((entry: { function?: string, text: string }) => entry.function === 'getOrgId' && entry.text.startsWith('const raw = '))
    const lines = indexText.split('\n')
    const at = lines.findIndex((line) => line.trim() === stay.text)
    expect(at).toBeGreaterThan(0)
    const [moved] = lines.splice(at, 1)
    lines.push('/*', 'function getOrgId(req) {', '*/', moved) // a fake header in a comment right above the moved read
    const { problems } = ratchet.measureSeal(ratchet.createSource(repoRoot, { [IX]: lines.join('\n') }), pins.seal, pins.exclusions, pins.tokens)
    expect(problems).toEqual([`seal stays entry ${IX}:${lines.length} is not inside function getOrgId`])
  }, HEAVY)

  it('a read disguised behind `/* */` or a leading `*` stays in the seal', () => {
    const overlay = { [IX]: `${indexText}\n/* x */ const a = getOrgId(req)\nconst b = 1\n  * getOrgId(req)\n` }
    expect(evaluateOverlay(overlay).problems).toContain(sealRise('ix', 'getOrgId', 2))
  }, HEAVY)

  it('core cells ratchet on code too: a comment mention traded for code in a discovery file moves core, coreExtra and coreForms', () => {
    const file = 'routes/attendance-admin.ts'
    const rel = `${ratchet.CORE_SRC_DIR}/${file}`
    const text = readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n')
    const problems = tradeProblems(
      { [rel]: `${text}\n// getOrgId(req) and req.headers['x-tenant-id']\n` },
      { [rel]: `${text}\nconst traded = [getOrgId(req), req.headers['x-tenant-id']]\n` },
    )
    const at = (table: 'core' | 'coreExtra' | 'coreForms', token: string) => (pins[table][file]?.[token] ?? 0)
    expect(problems).toEqual([
      `cell rose ${at('core', 'x-tenant-id')} -> ${at('core', 'x-tenant-id') + 1}: core|${file}|x-tenant-id`,
      `cell rose ${at('coreExtra', 'getOrgId(')} -> ${at('coreExtra', 'getOrgId(') + 1}: coreExtra|${file}|getOrgId(`,
      `cell rose ${at('coreForms', 'org-header-read')} -> ${at('coreForms', 'org-header-read') + 1}: coreForms|${file}|org-header-read`,
      `cell rose ${at('coreForms', 'helper-call')} -> ${at('coreForms', 'helper-call') + 1}: coreForms|${file}|helper-call`,
    ])
  }, HEAVY)
})

describe('AOI ratchet (a): seal.goes only goes down; new seal targets need a source-anchored waiver', () => {
  const routeRead = "orgId: typeof req.query.orgId === 'string' ? req.query.orgId : undefined,"
  const moved = {
    group: 'ix',
    file: 'plugins/plugin-attendance/index.cjs',
    text: routeRead,
    tokens: ['query.orgId'],
    why: 'moved into stays to lower seal.goes without removing a single read',
    count: pins.seal.goes.ix['query.orgId'],
  }
  const withMoved = () => {
    const head = clone(pins)
    head.seal.stays = [...head.seal.stays, moved]
    return head
  }
  // The same reads as stays entries that name the anchor of their lines (round-3 follow-up, Fix 2): one
  // entry per route registration, and one without an anchor for the reads in handlers bound to a
  // variable and registered elsewhere (no route literal and no named function around them).
  const anchoredMoved = () => {
    const counts = new Map<string | null, number>()
    for (const line of ratchet.sealLines(repoRoot, 'ix', pins.exclusions, pins.tokens).filter((entry: { text: string }) => entry.text === routeRead)) {
      counts.set(line.route, (counts.get(line.route) ?? 0) + 1)
    }
    return [...counts].map(([route, count]) => (route ? { ...moved, route, count } : { ...moved, count }))
  }
  const withAnchoredMoved = () => {
    const head = clone(pins)
    head.seal.stays = [...head.seal.stays, ...anchoredMoved()]
    return head
  }

  it('C10: moving route reads into seal.stays lowers seal.goes, changes no cell, and is red without a seal waiver', () => {
    const entries = anchoredMoved()
    expect(entries.filter((entry) => 'route' in entry).length).toBeGreaterThan(1)
    expect(entries.reduce((sum, entry) => sum + entry.count, 0)).toBe(pins.seal.goes.ix['query.orgId'])
    const { headPins, problems } = evaluateOverlay({}, withAnchoredMoved())
    expect(headPins.seal.goes.ix['query.orgId']).toBe(0)
    expect(headPins.plugin).toEqual(pins.plugin)
    expect(problems).toEqual(entries.map(() => `seal stays entry added without a seal waiver: ix plugins/plugin-attendance/index.cjs "${routeRead}"`))
  }, HEAVY)

  it('C10 without anchors: one entry naming no anchor for reads inside route handlers is itself a seal problem', () => {
    const { problems } = ratchet.buildPins(ratchet.createSource(repoRoot), withMoved())
    expect(problems.length).toBeGreaterThan(0)
    for (const problem of problems) expect(problem).toMatch(/^seal stays entry plugins\/plugin-attendance\/index\.cjs:\d+ names no anchor but sits inside route GET \/api\/attendance\//)
  }, HEAVY)

  it('a seal waiver with the exact line and a long enough reason accepts it; a short reason does not', () => {
    const head = withAnchoredMoved()
    head.sealWaivers = [{ file: moved.file, text: routeRead, reason: 'reviewed: these schema inputs are forwarded, not chosen' }]
    expect(evaluateOverlay({}, head).problems).toEqual([])
    head.sealWaivers = [{ file: moved.file, text: routeRead, reason: 'too short' }]
    expect(evaluateOverlay({}, head).problems).toEqual(anchoredMoved().map(() => `seal waiver reason shorter than 30 characters: ix plugins/plugin-attendance/index.cjs "${routeRead}"`))
  }, HEAVY)

  it('raising the count of an existing stays entry is an addition', () => {
    const base = clone(pins)
    const head = clone(pins)
    base.seal.stays = [...base.seal.stays, { ...moved, count: 1 }]
    head.seal.stays = [...head.seal.stays, { ...moved, count: 2 }]
    const problems = ratchet.compareWithBase({ basePins: base, headPins: head, measured: ratchet.measure(repoRoot, pins.tokens), sealGoes: pins.seal.goes })
    expect(problems).toEqual([`seal stays entry added without a seal waiver: ix plugins/plugin-attendance/index.cjs "${routeRead}"`])
  }, HEAVY)

  it('a seal waiver must anchor to a code line of its file', () => {
    const fake = { ...moved, text: 'const notInTheSource = req.query.orgId', count: 1 }
    const head = clone(pins)
    head.seal.stays = [...head.seal.stays, fake]
    head.sealWaivers = [{ file: fake.file, text: fake.text, reason: 'reviewed: a line that does not exist in the source' }]
    const problems = ratchet.compareWithBase({
      basePins: pins, headPins: head, measured: ratchet.measure(repoRoot, pins.tokens), sealGoes: pins.seal.goes, sealSource: ratchet.createSource(repoRoot),
    })
    expect(problems).toEqual([`seal waiver not anchored to a code line: ix plugins/plugin-attendance/index.cjs "${fake.text}"`])
  }, HEAVY)

  it('seal.goes falling is clean; rising is red even with a matching cell waiver', () => {
    const lower = clone(pins.seal.goes)
    lower.ix.getOrgId -= 1
    const measured = ratchet.measure(repoRoot, pins.tokens)
    expect(ratchet.compareWithBase({ basePins: pins, headPins: pins, measured, sealGoes: lower })).toEqual([])
    const higher = clone(pins.seal.goes)
    higher.lib['body?.orgId'] += 1
    const head = clone(pins)
    head.waivers = [{ cell: 'seal.goes.lib|body?.orgId', from: 0, to: 1, lines: ['x:1'], reason: 'tries to waive a seal rise' }]
    expect(ratchet.compareWithBase({ basePins: pins, headPins: head, measured, sealGoes: higher })).toEqual([
      'seal distance rose 0 -> 1: seal.goes.lib|body?.orgId (no waiver path)',
    ])
  }, HEAVY)
})

describe('AOI ratchet, round-3 follow-up Fix 1: the quoted literal tokens are counted inside string and template text', () => {
  const cases: Array<[string, string, number]> = [
    ['inside a string', `const q = "SELECT 1 FROM t WHERE org_id = 'default'"`, 1],
    ['inside a template without substitutions', "const q = `SELECT 1 FROM t WHERE org_id = 'default'`", 1],
    ['inside a template part between substitutions', "const q = `SELECT ${cols} FROM t WHERE org_id = 'default' AND x = ${x}`", 1],
    ['in a middle and a tail part', "const q = `${a}'default'${b} 'default'`", 2],
    ['inside a tagged template', "const q = sql`SELECT 1 WHERE org_id = 'default'`", 1],
    ['as the whole value, once', "const d = 'default'", 1],
    ['not inside a comment', "// org_id = 'default'\n/* org_id = 'default' */", 0],
    ['not inside a regex literal', "const r = /'default'/", 0],
    ['not with other quotes', 'const q = "org_id = \\"default\\""', 0],
  ]
  for (const [label, text, count] of cases) {
    it(`'default' ${label}: ${count}`, () => {
      expect(ratchet.countToken(`${text}\n`, "'default'")).toBe(count)
    })
  }

  it('no other token is read from the text: a header name inside a longer string or template part still counts nothing', () => {
    expect(ratchet.countToken("a('x-org-id header', `X-Org-Id: ${v}`, `${v} x-tenant-id`)\n", 'x-org-id')).toBe(0)
    expect(ratchet.countToken("a('x-org-id header', `X-Org-Id: ${v}`, `${v} x-tenant-id`)\n", 'x-tenant-id')).toBe(0)
  })

  it('an occurrence is attributed to its own line inside a multi-line template', () => {
    const facts = ratchet.analyzeText("const q = `SELECT 1\n  FROM t\n  WHERE org_id = 'default'`\n", { kind: 'js', tokens: ["'default'"] })
    expect(facts.tokenHits.get("'default'")).toEqual([3])
  })

  it("the SQL org default in AttendanceDecisionTrace.ts (a query template) is counted again and pinned", () => {
    const file = 'services/AttendanceDecisionTrace.ts'
    const text = readFileSync(path.join(repoRoot, ratchet.CORE_SRC_DIR, file), 'utf8').replace(/\r\n/g, '\n')
    const hits = ratchet.analyzeText(text, { kind: 'ts', label: file, tokens: ["'default'"] }).tokenHits.get("'default'")
    expect(hits).toHaveLength(1)
    expect(text.split('\n')[hits[0] - 1]).toContain("FROM attendance_rules WHERE org_id = 'default'")
    expect(pins.core[file]["'default'"]).toBe(1)
  })
})

describe('AOI ratchet, round-3 follow-up Fix 2: a stays entry in an anonymous route handler is anchored to its route', () => {
  const ts = ratchet.loadTypeScript()
  const RUN = '/api/attendance/auto-absence/run'
  const ABANDON = '/api/attendance/auto-absence/scheduled-runs/:runId/abandon'
  const TARGET = 'orgId: targetOrgId,'
  // The statement that registers a route (`addRoute(METHOD, path, ...)`), on the syntax tree: [start, end).
  const routeStatement = (text: string, routePath: string) => {
    const sourceFile = ts.createSourceFile('index.cjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const found: Array<{ start: number, end: number }> = []
    const visit = (node: any) => {
      if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
        const arg = node.expression.arguments[1]
        if (arg && ts.isStringLiteral(arg) && arg.text === routePath) found.push({ start: node.getStart(sourceFile), end: node.end })
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
    expect(found, routePath).toHaveLength(1)
    return found[0]
  }
  const sealOf = (overlay: Record<string, string>) => ratchet.measureSeal(ratchet.createSource(repoRoot, overlay), pins.seal, pins.exclusions, pins.tokens)
  const targetLines = (overlay: Record<string, string>) => ratchet.sealLines(ratchet.createSource(repoRoot, overlay), 'ix', pins.exclusions, pins.tokens)
    .filter((line: { text: string }) => line.text === TARGET)

  it('the two orgId: targetOrgId, lines are pinned by route, one entry each', () => {
    const entries = pins.seal.stays.filter((stay: { text: string }) => stay.text === TARGET)
    expect(entries.map((stay: any) => [stay.route, stay.count ?? 1, stay.function])).toEqual([[`POST ${RUN}`, 1, undefined], [`POST ${ABANDON}`, 1, undefined]])
    expect(targetLines({}).map((line: any) => [line.route, line.fn])).toEqual([[`POST ${RUN}`, null], [`POST ${ABANDON}`, null]])
  }, HEAVY)

  it('the anchor is the nearest route registration (method and path) or named function', () => {
    const text = [
      "context.api.http.addRoute('POST', '/api/aoi/a', withPermission('p', async (req, res) => { res.json({ orgId: getOrgId(req) }) }))",
      "router.get('/api/aoi/b', function namedHandler(req, res) { return getOrgId(req) })",
      "function outer() { app.post('/api/aoi/c', (req) => getOrgId(req)) }",
      'function plain() { return [1].map(() => getOrgId(req)) }',
      "foo('/api/aoi/d', (req) => getOrgId(req))",
      "context.api.http.addRoute('POST', base + '/e', (req) => getOrgId(req))",
      "router.use('/api/aoi/f', (req) => getOrgId(req))",
      "addRoute('get', `/api/aoi/g`, (req) => getOrgId(req))",
      "addRoute('POST', 'api/aoi/h', (req) => getOrgId(req))",
      '',
    ].join('\n')
    expect(ratchet.analyzeText(text, { kind: 'js', tokens: [] }).sealHits.get('getOrgId')).toEqual([
      { line: 1, fn: null, route: 'POST /api/aoi/a' },
      { line: 2, fn: 'namedHandler', route: null }, // the named handler is nearer than its registration
      { line: 3, fn: 'outer', route: 'POST /api/aoi/c' }, // the registration is nearer than outer
      { line: 4, fn: 'plain', route: null },
      { line: 5, fn: null, route: null }, // foo is no HTTP method
      { line: 6, fn: null, route: null }, // the path is not a literal
      { line: 7, fn: null, route: null }, // use is no HTTP method
      { line: 8, fn: null, route: 'GET /api/aoi/g' },
      { line: 9, fn: null, route: null }, // no leading slash: not a route path
    ])
  })

  it('moving a route registration elsewhere in the file, method and path kept, stays green', () => {
    const run = routeStatement(indexText, RUN)
    const block = indexText.slice(run.start, run.end)
    const without = indexText.slice(0, run.start) + indexText.slice(run.end)
    const abandon = routeStatement(without, ABANDON)
    const moved = `${without.slice(0, abandon.end)}\n    ${block}${without.slice(abandon.end)}`
    const before = targetLines({})
    const after = targetLines({ [IX]: moved })
    expect(after.map((line: any) => line.route)).toEqual([`POST ${ABANDON}`, `POST ${RUN}`]) // the order really changed
    expect(after.map((line: any) => line.line)).not.toEqual(before.map((line: any) => line.line))
    const seal = sealOf({ [IX]: moved })
    expect(seal.problems).toEqual([])
    expect(seal.goes).toEqual(pins.seal.goes)
    expect(evaluateOverlay({ [IX]: moved }).problems).toEqual([])
  }, HEAVY)

  it('renaming the path or changing the method is red; re-pinning the entry to the new route is red at compare', () => {
    const notAnchored = `seal stays entry not anchored: ${IX} "${TARGET}" inside route POST ${RUN} matches 0, expected 1`
    const renamed = indexText.replace(`'${RUN}',`, `'${RUN}-renamed',`)
    expect(renamed).not.toBe(indexText)
    const seal = sealOf({ [IX]: renamed })
    expect(seal.problems).toEqual([notAnchored])
    expect(seal.goes.ix.getOrgId).toBe(pins.seal.goes.ix.getOrgId + 1)
    const run = routeStatement(indexText, RUN)
    const methodChanged = indexText.slice(0, run.start) + indexText.slice(run.start, run.end).replace("'POST',", "'PUT',") + indexText.slice(run.end)
    expect(sealOf({ [IX]: methodChanged }).problems).toEqual([notAnchored])
    const repinned = clone(pins)
    for (const stay of repinned.seal.stays) if (stay.route === `POST ${RUN}`) stay.route = `POST ${RUN}-renamed`
    const source = ratchet.createSource(repoRoot, { [IX]: renamed })
    const { pins: headPins, problems } = ratchet.buildPins(source, repinned)
    expect(problems).toEqual([])
    expect(ratchet.evaluate({ source, headPins, base: { status: 'present', pins } }).problems).toEqual([
      `seal stays entry added without a seal waiver: ix ${IX} "${TARGET}"`,
    ])
  }, HEAVY)

  it('an entry must name the anchor of its lines: no anchor, a function or both, for lines in a route handler, is a problem', () => {
    const [runLine, abandonLine] = targetLines({}).map((line: { line: number }) => line.line)
    const withEntry = (entry: Record<string, unknown>) => {
      const seal = clone(pins.seal)
      seal.stays = [...seal.stays.filter((stay: { text: string }) => stay.text !== TARGET), { group: 'ix', file: IX, text: TARGET, tokens: ['getOrgId'], why: 'a probe entry for the anchor rule', ...entry }]
      return ratchet.measureSeal(repoRoot, seal, pins.exclusions, pins.tokens).problems
    }
    expect(withEntry({ count: 2 })).toEqual([
      `seal stays entry ${IX}:${runLine} names no anchor but sits inside route POST ${RUN}`,
      `seal stays entry ${IX}:${abandonLine} names no anchor but sits inside route POST ${ABANDON}`,
    ])
    expect(withEntry({ count: 2, function: 'resolveHolidayWritePayload' })).toEqual([
      `seal stays entry ${IX}:${runLine} is anchored to route POST ${RUN}, pinned function resolveHolidayWritePayload`,
      `seal stays entry ${IX}:${abandonLine} is anchored to route POST ${ABANDON}, pinned function resolveHolidayWritePayload`,
    ])
    expect(withEntry({ route: `POST ${RUN}`, function: 'resolveHolidayWritePayload' })).toEqual([
      `seal stays entry ${IX} "${TARGET}" names both a route and a function`,
    ])
  }, HEAVY)
})

describe('AOI ratchet J1 (round 4): compare measures the union of the base and HEAD discovery sets', () => {
  const ATG = 'services/ApprovalTemplateGroupService.ts'
  const atgPath = `${ratchet.CORE_SRC_DIR}/${ATG}`
  const atgText = readFileSync(path.join(repoRoot, atgPath), 'utf8').replace(/\r\n/g, '\n')
  // The refuter's edit (R1): its only `attendance_`, in a comment at line 922, becomes `attendance-`.
  const atgEdited = () => {
    const lines = atgText.split('\n')
    expect(lines[921]).toContain('finding_attendance_denied_renders_as_all_clear')
    expect(atgText.split('attendance_').length - 1, 'the only attendance_ of the file').toBe(1)
    lines[921] = lines[921].replace('attendance_', 'attendance-')
    return lines.join('\n')
  }
  const newReads = ['export const aoiProbeQuery = (req: any) => req.query.orgId', "export const aoiProbeHeader = (req: any) => req.get('x-org-id')"]
  const leftReads = [
    `cell rose 0 -> 1: core|${ATG}|x-org-id`,
    `cell rose 0 -> 1: core|${ATG}|query.orgId`,
    `cell rose 0 -> 1: coreForms|${ATG}|request-org-member`,
    `cell rose 0 -> 1: coreForms|${ATG}|org-header-read`,
  ]
  const leftWaiver = { cell: `discovery|${ATG}`, from: 'present', to: 'absent', lines: [`${atgPath}:922`], reason: 'reviewed: the comment no longer names the table' }

  it('the file is discovered today, and the one-character comment edit alone drops it from discovery', () => {
    expect(pins.discovery).toContain(ATG)
    expect(ratchet.discoverCoreFiles(ratchet.createSource(repoRoot, { [atgPath]: atgEdited() }), pins.tokens.discovery, pins.tokens.discoveryForms, pins.tokens)).not.toContain(ATG)
  }, HEAVY)

  it("R1 witness: the edit at :922 with new reads is red, the file's cells measured at HEAD although HEAD no longer discovers it", () => {
    const { headPins, problems } = evaluateOverlay({ [atgPath]: `${atgEdited()}\n${newReads.join('\n')}\n` })
    expect(headPins.discovery).not.toContain(ATG)
    expect(problems).toEqual([`core file left the discovery set: ${ATG}`, ...leftReads])
  }, HEAVY)

  it('leaving is a problem of its own; a present -> absent waiver clears only that, never the reads', () => {
    expect(evaluateOverlay({ [atgPath]: atgEdited() }).problems).toEqual([`core file left the discovery set: ${ATG}`])
    const waived = { ...clone(pins), waivers: [leftWaiver] }
    expect(evaluateOverlay({ [atgPath]: atgEdited() }, waived).problems).toEqual([])
    expect(evaluateOverlay({ [atgPath]: `${atgEdited()}\n${newReads.join('\n')}\n` }, waived).problems).toEqual(leftReads)
  }, HEAVY)

  it('deleting a discovered file is leaving too', () => {
    expect(evaluateOverlay({ [atgPath]: null }).problems).toEqual([`core file left the discovery set: ${ATG}`])
  }, HEAVY)

  it('compareWithBase: a base file missing from the HEAD discovery set is red unless waived; its rows, when measured, still compare', () => {
    const basePins = { tokens: { core: ["'default'"], coreExtra: [], forms: [] }, core: { 'routes/a.ts': { "'default'": 1 } }, coreExtra: { 'routes/a.ts': {} }, coreForms: { 'routes/a.ts': {} }, discovery: ['routes/a.ts'] }
    const head = { ...clone(basePins), core: {}, coreExtra: {}, coreForms: {}, discovery: [] as string[] }
    expect(ratchet.compareWithBase({ basePins, headPins: head, measured: head })).toEqual(['core file left the discovery set: routes/a.ts'])
    const waived = { ...head, waivers: [{ cell: 'discovery|routes/a.ts', from: 'present', to: 'absent', lines: ['routes/a.ts:1'], reason: 'reviewed' }] }
    expect(ratchet.compareWithBase({ basePins, headPins: waived, measured: head })).toEqual([])
    const union = { ...head, core: { 'routes/a.ts': { "'default'": 2 } } }
    expect(ratchet.compareWithBase({ basePins, headPins: waived, measured: union })).toEqual(["cell rose 1 -> 2: core|routes/a.ts|'default'"])
  })
})

describe('AOI ratchet: merge-base comparison', () => {
  const base = {
    tokens: { plugin: ['getOrgId(', 'body?.orgId'], core: ["'default'"], coreExtra: ['getOrgId('], discovery: ["'default'"], forms: ['request-org-member'], discoveryForms: ['request-org-member'], helperCalls: ['getOrgId'] },
    plugin: { ix: { 'getOrgId(': 5, 'body?.orgId': 1 }, lib: { 'getOrgId(': 0, 'body?.orgId': 3 }, rest: { 'getOrgId(': 0, 'body?.orgId': 0 } },
    forms: { ix: { 'request-org-member': 0 }, lib: { 'request-org-member': 0 }, rest: { 'request-org-member': 0 } },
    core: { 'routes/a.ts': { "'default'": 2 } },
    coreExtra: { 'routes/a.ts': {} },
    coreForms: { 'routes/a.ts': {} },
    discovery: ['routes/a.ts'],
    waivers: [] as unknown[],
  }

  it('no change and decreases are clean', () => {
    expect(ratchet.compareWithBase({ basePins: base, headPins: base, measured: base })).toEqual([])
    const lower = clone(base)
    lower.plugin.ix['getOrgId('] = 4
    lower.core['routes/a.ts']["'default'"] = 0
    expect(ratchet.compareWithBase({ basePins: base, headPins: lower, measured: lower })).toEqual([])
  })

  it('a rise is red, also when the pin was raised with it, unless an exact waiver with lines and a reason exists', () => {
    const head = clone(base)
    head.plugin.lib['body?.orgId'] = 4
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual(['cell rose 3 -> 4: plugin.lib|body?.orgId'])
    const waived = clone(head)
    waived.waivers = [{ cell: 'plugin.lib|body?.orgId', from: 3, to: 4, lines: ['lib/x.cjs:10'], reason: 'reviewed: explained here' }]
    expect(ratchet.compareWithBase({ basePins: base, headPins: waived, measured: head })).toEqual([])
    for (const broken of [
      { cell: 'plugin.lib|body?.orgId', from: 3, to: 5, lines: ['lib/x.cjs:10'], reason: 'wrong to' },
      { cell: 'plugin.lib|body?.orgId', from: 3, to: 4, lines: [], reason: 'no lines' },
      { cell: 'plugin.lib|body?.orgId', from: 3, to: 4, lines: ['lib/x.cjs:10'], reason: '  ' },
      { cell: 'plugin.ix|body?.orgId', from: 3, to: 4, lines: ['lib/x.cjs:10'], reason: 'wrong cell' },
    ]) {
      const bad = clone(head)
      bad.waivers = [broken]
      expect(ratchet.compareWithBase({ basePins: base, headPins: bad, measured: head }), JSON.stringify(broken)).toHaveLength(1)
    }
  })

  it('a rise in the rest group or a forms cell is red', () => {
    const head = clone(base)
    head.plugin.rest['body?.orgId'] = 1
    head.forms.lib['request-org-member'] = 2
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([
      'cell rose 0 -> 2: forms.lib|request-org-member',
      'cell rose 0 -> 1: plugin.rest|body?.orgId',
    ])
  })

  it('a core file joining the discovery set is red (and so are its cells)', () => {
    const head = clone(base) as typeof base & { core: Record<string, unknown>, coreExtra: Record<string, unknown>, coreForms: Record<string, unknown> }
    head.discovery = ['routes/a.ts', 'routes/b.ts']
    head.core['routes/b.ts'] = { "'default'": 1 }
    head.coreExtra['routes/b.ts'] = {}
    head.coreForms['routes/b.ts'] = {}
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([
      'core file joined the discovery set: routes/b.ts',
      "cell rose 0 -> 1: core|routes/b.ts|'default'",
    ])
  })

  it('removing a token, a form or a helper from a list is red unless waived', () => {
    const head = clone(base)
    head.tokens.plugin = ['getOrgId(']
    head.tokens.forms = []
    head.tokens.discoveryForms = []
    head.tokens.helperCalls = []
    delete (head.plugin.ix as Record<string, number>)['body?.orgId']
    delete (head.plugin.lib as Record<string, number>)['body?.orgId']
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([
      'token removed from the plugin list: body?.orgId',
      'token removed from the forms list: request-org-member',
      'token removed from the discoveryForms list: request-org-member',
      'token removed from the helperCalls list: getOrgId',
    ])
    head.waivers = [
      { cell: 'tokens|plugin|body?.orgId', from: 'listed', to: 'removed', lines: ['n/a'], reason: 'reviewed removal' },
      { cell: 'tokens|forms|request-org-member', from: 'listed', to: 'removed', lines: ['n/a'], reason: 'reviewed removal' },
      { cell: 'tokens|discoveryForms|request-org-member', from: 'listed', to: 'removed', lines: ['n/a'], reason: 'reviewed removal' },
      { cell: 'tokens|helperCalls|getOrgId', from: 'listed', to: 'removed', lines: ['n/a'], reason: 'reviewed removal' },
    ]
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([])
  })

  it('the command fails closed when the base cannot be resolved', () => {
    for (const args of [['compare'], ['compare', '--base', '0000000000000000000000000000000000000001']]) {
      let status = 0
      let stderr = ''
      try {
        execFileSync(process.execPath, [scriptPath, ...args], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        status = (error as { status: number }).status
        stderr = String((error as { stderr: Buffer }).stderr)
      }
      expect(status, args.join(' ')).toBe(1)
      expect(stderr).toContain('failing closed')
    }
  })
})

describe('AOI ratchet (e): an absent base pin file bootstraps; any git failure fails closed', () => {
  const PIN_ROW = `100644 blob ${'a'.repeat(40)}\t${ratchet.PINS_PATH}`
  const SCRIPT_ROW = `100644 blob ${'b'.repeat(40)}\t${ratchet.SCRIPT_PATH}`
  const fakeGit = (answers: { shallow?: string, lsTree?: string | Error, catFile?: string | Error }) => (args: string[]) => {
    const pick = (value: string | Error | undefined) => {
      if (value instanceof Error) throw value
      return value ?? ''
    }
    if (args[0] === 'rev-parse') return answers.shallow ?? 'false'
    if (args[0] === 'ls-tree') return pick(answers.lsTree)
    if (args[0] === 'cat-file') return pick(answers.catFile)
    throw new Error(`unexpected git ${args.join(' ')}`)
  }

  it('neither the pin file nor the script at the base: absent (bootstrap)', () => {
    expect(ratchet.readBasePins('base', fakeGit({ lsTree: '' }))).toEqual({ status: 'absent' })
    const result = ratchet.evaluate({ source: ratchet.createSource(repoRoot), headPins: pins, base: { status: 'absent' } })
    expect(result).toEqual({ problems: [], bootstrap: true })
  }, HEAVY)

  it('a readable pin file at the base: present', () => {
    const result = ratchet.readBasePins('base', fakeGit({ lsTree: `${PIN_ROW}\n${SCRIPT_ROW}`, catFile: '{"schema":2}' }))
    expect(result).toEqual({ status: 'present', pins: { schema: 2 } })
  })

  it('every other outcome is an error that compare turns into a failure', () => {
    const cases: Array<[string, Parameters<typeof fakeGit>[0]]> = [
      ['ls-tree fails (bad revision, unreadable tree)', { lsTree: new Error('fatal: not a tree object') }],
      ['cat-file fails (unreadable object)', { lsTree: PIN_ROW, catFile: new Error('fatal: bad object') }],
      ['shallow clone', { shallow: 'true', lsTree: '' }],
      ['script present, pin file absent', { lsTree: SCRIPT_ROW }],
      ['pin path is not a file', { lsTree: `040000 tree ${'c'.repeat(40)}\t${ratchet.PINS_PATH}`, catFile: '{"schema":2}' }],
      ['pin file does not parse', { lsTree: PIN_ROW, catFile: '{ not json' }],
    ]
    for (const [label, answers] of cases) {
      const result = ratchet.readBasePins('base', fakeGit(answers))
      expect(result.status, label).toBe('error')
      expect(ratchet.evaluate({ source: ratchet.createSource(repoRoot), headPins: pins, base: result }).problems, label).toHaveLength(1)
    }
  })

  it('a base pin file with another schema (the round-2 schema 3 included) fails closed with a values-free reason', () => {
    for (const schema of [3, 5]) {
      const result = ratchet.evaluate({ source: ratchet.createSource(repoRoot), headPins: pins, base: { status: 'present', pins: { ...clone(pins), schema } } })
      expect(result.problems, `schema ${schema}`).toEqual([
        `the base pin file has schema ${schema} and this ratchet reads schema ${ratchet.PIN_SCHEMA}; counts are not comparable across schemas, failing closed`,
      ])
      expect(result.bootstrap).toBe(false)
    }
  })

  it('a HEAD pin file with another schema is a problem even when the base bootstraps', () => {
    const result = ratchet.evaluate({ source: ratchet.createSource(repoRoot), headPins: { ...clone(pins), schema: 3 }, base: { status: 'absent' } })
    expect(result.problems).toEqual([`the HEAD pin file has schema 3; this ratchet reads schema ${ratchet.PIN_SCHEMA}`])
  }, HEAVY)

  it('real git: an object that is not in the repository is an error, not an absent file', () => {
    const result = ratchet.readBasePins('0000000000000000000000000000000000000001', ratchet.defaultGit(repoRoot))
    expect(result.status).toBe('error')
  })
})
