import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// AOI-0 ratchet and discovery guard (ADR census-and-adr v3.1 §1.2). The pins live in
// attendance-org-isolation-ratchet.pins.json beside this file; the counting and the merge-base
// comparison live in scripts/ops/attendance-org-isolation-ratchet.mjs (also run by the workflow
// attendance-org-isolation-ratchet.yml with full history). Regenerate the measured parts of the pins
// with `node scripts/ops/attendance-org-isolation-ratchet.mjs pin`.

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const scriptPath = fileURLToPath(new URL('../../../../scripts/ops/attendance-org-isolation-ratchet.mjs', import.meta.url))
const ratchet = await import('../../../../scripts/ops/attendance-org-isolation-ratchet.mjs')
const pins = JSON.parse(readFileSync(new URL('./attendance-org-isolation-ratchet.pins.json', import.meta.url), 'utf8'))
const FIXTURE_DIR = 'packages/core-backend/tests/fixtures/attendance-org-isolation-ratchet'
const fixture = (name: string) => readFileSync(new URL(`../fixtures/attendance-org-isolation-ratchet/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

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
  'resolveAttendanceOnboardingOrgId', 'DEFAULT_ATTENDANCE_ORG_ID', 'resolveCalendarSlaOrgId', 'global_default_rule',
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
const FORM_NAMES = ['bracket-orgId', 'destructured-orgId', 'x-org-id-any-case', 'x-tenant-id-any-case', 'attendanceOrgId', 'parenthesized-request-orgId']
const IX = 'plugins/plugin-attendance/index.cjs'

// Measures a tree overlaid in memory, regenerates its pins (so only the base comparison can fail)
// and runs what `compare` runs against the committed pins (or `basePins`) as the base.
function evaluateOverlay(overlay: Record<string, string | null>, headPinsIn = pins, basePins = pins) {
  const source = ratchet.createSource(repoRoot, overlay)
  const { pins: headPins, problems } = ratchet.buildPins(source, headPinsIn)
  expect(problems, 'the overlay keeps every seal stays entry anchored').toEqual([])
  return { headPins, ...ratchet.evaluate({ source, headPins, base: { status: 'present', pins: basePins } }) }
}
// A trade: the base is the tree with `baseOverlay`, pinned; HEAD is the tree with `headOverlay`.
function tradeProblems(baseOverlay: Record<string, string | null>, headOverlay: Record<string, string | null>) {
  const { pins: basePins, problems } = ratchet.buildPins(ratchet.createSource(repoRoot, baseOverlay), pins)
  expect(problems, 'the base overlay keeps every seal stays entry anchored').toEqual([])
  return evaluateOverlay(headOverlay, pins, basePins).problems
}
const indexText = readFileSync(new URL('../../../../plugins/plugin-attendance/index.cjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const engineText = readFileSync(new URL('../../../../plugins/plugin-attendance/engine/index.cjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

describe('AOI ratchet: pins equal the source, cell by cell', () => {
  const measured = ratchet.measure(repoRoot, pins.tokens, pins.exclusions)
  const seal = ratchet.measureSeal(repoRoot, pins.seal, pins.exclusions)

  it('uses the ADR token lists (23 plugin + 6 helpers x 3 groups, 15 core, 13 discovery) plus the core getOrgId( row and the forms', () => {
    expect(pins.schema).toBe(ratchet.PIN_SCHEMA)
    expect(pins.tokens.plugin).toEqual([...ADR_PLUGIN_TOKENS, ...AOI0_HELPER_TOKENS])
    expect(pins.tokens.core).toEqual(ADR_CORE_TOKENS)
    expect(pins.tokens.discovery).toEqual(ADR_DISCOVERY_TOKENS)
    expect(pins.tokens.coreExtra).toEqual(['getOrgId('])
    expect(pins.tokens.forms).toEqual(FORM_NAMES)
    expect(Object.keys(ratchet.FORMS)).toEqual(FORM_NAMES)
    expect(pins.tokens.discoveryForms).toEqual(ratchet.DISCOVERY_FORMS)
    expect(pins.tokens.discoveryForms).not.toContain('attendanceOrgId')
    expect(pins.seal.tokens).toEqual(['body?.orgId', 'query?.orgId', 'body.orgId', 'query.orgId', '.tenantId', 'getOrgId'])
  })

  it('H6(d): every function named by a seal.stays entry is a counted plugin token', () => {
    const named = [...new Set(pins.seal.stays.map((stay: { function?: string }) => stay.function).filter(Boolean))]
    expect(named.filter((name) => !pins.tokens.plugin.includes(name))).toEqual([])
  })

  it('every plugin, forms, core, coreExtra and coreForms cell, the discovery set and the seal distances equal the pins', () => {
    const differences = ratchet.diffPins(pins, measured, seal.goes)
    expect(differences, 'run the pin command in the same change (cells only go down; a rise needs a waiver)').toEqual([])
  })

  it('discovery: the core files that touch attendance tables and read an org are exactly the 15 classified files', () => {
    expect(measured.discovery).toHaveLength(15)
    expect(measured.discovery).toEqual(pins.discovery)
    expect(Object.keys(pins.core).sort()).toEqual(pins.discovery)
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
    expect(ratchet.measureSeal(repoRoot, odd.seal).problems).toEqual(['seal stays entry has an unknown group: other'])
    const unanchored = clone(pins)
    unanchored.seal.stays = [...unanchored.seal.stays, { group: 'ix', file: ratchet.PLUGIN_INDEX, text: 'const absent = getOrgId(req)', tokens: ['getOrgId'], why: 'a line that is not in the source at all' }]
    expect(() => ratchet.renderPins(repoRoot, unanchored)).toThrow(/seal stays entry not anchored/)
    expect(ratchet.renderPins(repoRoot, pins)).toBe(readFileSync(new URL('./attendance-org-isolation-ratchet.pins.json', import.meta.url), 'utf8'))
  })

  it('carries no waiver, seal waiver or scan exclusion at introduction', () => {
    expect(pins.waivers).toEqual([])
    expect(pins.sealWaivers).toEqual([])
    expect(pins.exclusions).toEqual([])
  })
})

describe('AOI ratchet (c): the plugin scan covers every file under the plugin, recursively', () => {
  it('H6(c): the scanned plugin files are exactly the tracked files of the plugin, any extension, index + lib/** + rest', () => {
    const tracked = execFileSync('git', ['ls-files', '--', 'plugins/plugin-attendance'], { cwd: repoRoot, encoding: 'utf8' })
      .split('\n').filter((rel) => rel !== '').sort()
    expect(tracked.filter((rel) => !/\.(?:c|m)?js$/.test(rel)), 'non-script files exist, so this test checks more than the old filter').not.toEqual([])
    expect(ratchet.listPluginFiles(repoRoot)).toEqual(tracked)
    const groups = ['ix', 'lib', 'rest'].map((group) => ratchet.pluginGroupFiles(repoRoot, group))
    expect(groups.flat().sort()).toEqual(tracked)
    expect(groups[2]).toContain('plugins/plugin-attendance/engine/index.cjs')
  })

  it('a .js or .mjs helper inside the plugin is scanned like a .cjs one', () => {
    const { problems } = evaluateOverlay({
      'plugins/plugin-attendance/lib/helper.js': 'module.exports = (req) => req.query?.orgId\n',
      'plugins/plugin-attendance/engine/helper.mjs': "export const pick = (req) => req.body['orgId']\n",
    })
    const rise = (token: string) => `cell rose ${pins.plugin.lib[token]} -> ${pins.plugin.lib[token] + 1}: plugin.lib|${token}`
    expect(problems).toEqual([
      rise('req.query.orgId'), // the optional-chaining normalization adds this one
      rise('req.query?.orgId'),
      rise('query?.orgId'),
      rise('query.orgId'), // and this one
      'cell rose 0 -> 1: forms.rest|bracket-orgId',
      'seal distance rose 0 -> 1: seal.goes.lib|query?.orgId (no waiver path)',
    ])
  })

  it('a read in engine/ moves plugin.rest and seal.goes.rest', () => {
    const { problems } = evaluateOverlay({
      'plugins/plugin-attendance/engine/index.cjs': `${engineText}\nconst injected = req.body?.orgId\n`,
    })
    expect(problems).toEqual([
      'cell rose 0 -> 1: plugin.rest|req.body?.orgId',
      'cell rose 0 -> 1: plugin.rest|body?.orgId',
      'cell rose 0 -> 1: plugin.rest|body.orgId', // normalization
      'seal distance rose 0 -> 1: seal.goes.rest|body?.orgId (no waiver path)',
    ])
  })

  it('H6(c) R2.2: a CommonJS module with an unscanned extension (.inc) required from index.cjs is scanned', () => {
    const lib = (token: string) => `cell rose ${pins.plugin.lib[token]} -> ${pins.plugin.lib[token] + 1}: plugin.lib|${token}`
    const { problems } = evaluateOverlay({
      'plugins/plugin-attendance/lib/org-pick.inc': 'module.exports = (req) => req.body?.orgId\n',
      [IX]: `${indexText}\nconst orgPick = require('./lib/org-pick.inc')\n`,
    })
    expect(problems).toEqual([
      lib('req.body?.orgId'),
      lib('body?.orgId'),
      lib('body.orgId'),
      `seal distance rose ${pins.seal.goes.lib['body?.orgId']} -> ${pins.seal.goes.lib['body?.orgId'] + 1}: seal.goes.lib|body?.orgId (no waiver path)`,
    ])
  })

  it('H6(c): a .txt module in engine/ is scanned too', () => {
    const { problems } = evaluateOverlay({ 'plugins/plugin-attendance/engine/org.txt': 'module.exports = (req) => getOrgId(req)\n' })
    expect(problems).toEqual([
      'cell rose 0 -> 1: plugin.rest|getOrgId(',
      'cell rose 0 -> 1: plugin.rest|getOrgId',
      'seal distance rose 0 -> 1: seal.goes.rest|getOrgId (no waiver path)',
    ])
  })

  it('a read in a nested lib helper moves plugin.lib', () => {
    const { problems } = evaluateOverlay({
      'plugins/plugin-attendance/lib/nested/deeper/helper.cjs': 'module.exports = (req) => getOrgId(req)\n',
    })
    expect(problems).toEqual([
      `cell rose ${pins.plugin.lib['getOrgId(']} -> ${pins.plugin.lib['getOrgId('] + 1}: plugin.lib|getOrgId(`,
      `cell rose ${pins.plugin.lib.getOrgId} -> ${pins.plugin.lib.getOrgId + 1}: plugin.lib|getOrgId`,
      `seal distance rose ${pins.seal.goes.lib.getOrgId} -> ${pins.seal.goes.lib.getOrgId + 1}: seal.goes.lib|getOrgId (no waiver path)`,
    ])
  })

  it('a test-named file inside the plugin is scanned too; only a waived exclusion leaves the scan', () => {
    const overlay = { 'plugins/plugin-attendance/lib/helper.test.cjs': 'const id = req.query.orgId\n' }
    expect(evaluateOverlay(overlay).problems).toContain(`cell rose ${pins.plugin.lib['req.query.orgId']} -> ${pins.plugin.lib['req.query.orgId'] + 1}: plugin.lib|req.query.orgId`)
    const excluded = { ...clone(pins), exclusions: ['plugins/plugin-attendance/lib/helper.test.cjs'] }
    expect(evaluateOverlay(overlay, excluded).problems).toEqual(['path joined the scan exclusions: plugins/plugin-attendance/lib/helper.test.cjs'])
    excluded.waivers = [{ cell: 'exclusions|plugins/plugin-attendance/lib/helper.test.cjs', from: 'absent', to: 'present', lines: ['n/a'], reason: 'reviewed: test helper' }]
    expect(evaluateOverlay(overlay, excluded).problems).toEqual([])
  })

  it('the walk skips node_modules and refuses a symbolic link inside the plugin', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'aoi-ratchet-walk-'))
    try {
      const plugin = path.join(tempRoot, 'plugins', 'plugin-attendance')
      mkdirSync(path.join(plugin, 'lib'), { recursive: true })
      mkdirSync(path.join(plugin, 'node_modules', 'dep'), { recursive: true })
      mkdirSync(path.join(tempRoot, 'elsewhere'), { recursive: true })
      writeFileSync(path.join(plugin, 'index.cjs'), '\n')
      writeFileSync(path.join(plugin, 'lib', 'a.cjs'), '\n')
      writeFileSync(path.join(plugin, 'node_modules', 'dep', 'index.cjs'), '\n')
      writeFileSync(path.join(tempRoot, 'elsewhere', 'b.cjs'), '\n')
      expect(ratchet.listPluginFiles(tempRoot)).toEqual(['plugins/plugin-attendance/index.cjs', 'plugins/plugin-attendance/lib/a.cjs'])
      symlinkSync(path.join(tempRoot, 'elsewhere'), path.join(plugin, 'lib', 'linked'), 'junction')
      expect(() => ratchet.listPluginFiles(tempRoot)).toThrow(/symbolic link/)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('the fixtures sit outside every scan root and are never scanned', () => {
    for (const root of [ratchet.PLUGIN_DIR, ratchet.CORE_SRC_DIR]) expect(`${FIXTURE_DIR}/`.startsWith(`${root}/`)).toBe(false)
    const scanned = [...ratchet.listPluginFiles(repoRoot), ...ratchet.listCoreFiles(repoRoot)]
    expect(scanned.filter((rel: string) => rel.includes('attendance-org-isolation-ratchet'))).toEqual([])
  })
})

describe('AOI ratchet (d): forms the literal tokens miss', () => {
  const expected: Record<string, number> = {
    'bracket-orgId': 4,
    'destructured-orgId': 13, // H6(b): + nested, parenthesized, `=` / `await` / `(` then a line break, a `;` in a default, a quoted key
    'x-org-id-any-case': 3,
    'x-tenant-id-any-case': 2,
    attendanceOrgId: 3,
    'parenthesized-request-orgId': 7, // H6(b)
  }
  for (const form of FORM_NAMES) {
    it(`${form}: counts every positive fixture line and no negative one`, () => {
      expect(ratchet.countForm(fixture(`${form}.positive.cjs.txt`), form)).toBe(expected[form])
      expect(ratchet.countForm(fixture('negative.cjs.txt'), form)).toBe(0)
    })
  }

  it('none of the forms is counted by the literal ADR tokens alone (each spelling would add a read unseen)', () => {
    for (const form of ['bracket-orgId', 'destructured-orgId', 'attendanceOrgId', 'parenthesized-request-orgId']) {
      const text = fixture(`${form}.positive.cjs.txt`)
      expect(ADR_PLUGIN_TOKENS.filter((token) => ratchet.countLines(text, token) > 0), form).toEqual([])
    }
  })

  it('each form added to a plugin route moves its forms.ix cell', () => {
    const lines = [
      "const a = req.body['orgId']",
      'const { orgId } = parsed.data',
      "const h = req.get('X-Org-Id')",
      "const t = req.headers['X-TENANT-ID']",
      'const z = body.attendanceOrgId',
      'const p = (req.query || {}).orgId',
    ]
    const { problems } = evaluateOverlay({ 'plugins/plugin-attendance/index.cjs': `${indexText}\n${lines.join('\n')}\n` })
    expect(problems).toEqual(FORM_NAMES.map((form) => `cell rose ${pins.forms.ix[form]} -> ${pins.forms.ix[form] + 1}: forms.ix|${form}`))
  })

  it('a new core file touching an attendance table with only a form spelling joins discovery', () => {
    const { problems } = evaluateOverlay({
      'packages/core-backend/src/routes/aoi-probe.ts': "// reads attendance_records\nexport const pick = (req: any) => req.body['orgId']\n",
    })
    expect(problems).toEqual([
      'core file joined the discovery set: routes/aoi-probe.ts',
      'cell rose 0 -> 1: coreForms|routes/aoi-probe.ts|bracket-orgId',
    ])
  })

  it('H6(b) discovery reads the normalized text and the new form: `parsed.data?.orgId` or `(req.query || {}).orgId` joins', () => {
    const { problems } = evaluateOverlay({
      'packages/core-backend/src/routes/aoi-probe-a.ts': "// reads attendance_records\nexport const pick = (parsed: any) => parsed.data?.orgId\n",
      'packages/core-backend/src/routes/aoi-probe-b.ts': "// reads attendance_records\nexport const pick = (req: any) => (req.query || {}).orgId\n",
    })
    expect(problems).toEqual([
      'core file joined the discovery set: routes/aoi-probe-a.ts',
      'core file joined the discovery set: routes/aoi-probe-b.ts',
      'cell rose 0 -> 1: core|routes/aoi-probe-a.ts|.data.orgId',
      'cell rose 0 -> 1: coreForms|routes/aoi-probe-b.ts|parenthesized-request-orgId',
    ])
  })
})

describe('AOI ratchet (b): only genuine comments leave the seal', () => {
  it('the comment mask follows the fixture line by line', () => {
    const lines = fixture('comments.cjs.txt').split('\n')
    expect(ratchet.codeMask(lines)).toEqual([
      false, false, false, false, false, // //, one-line block, a /** ... */ block
      true, true, true, // code after */, code before //, plain code
      true, // a `*` line outside a block is code
      false, false, true, // a block opened at line start, code after its */
      true, false, // H6(a): `x /*` opens a block after code, so the next ` * getOrgId(req)` line is a comment
      false, false, false, // the block closes at `*/`, then a // comment; blank lines
    ])
  })

  // A `//` line that carries the token and nothing else of interest.
  const lineCommentWith = (lines: string[], has: (line: string) => boolean) =>
    lines.findIndex((line) => line.trim().startsWith('//') && has(line))

  it('O2 trade: deleting a comment mention and adding a real getOrgId(req) raises the code cells and seal.goes', () => {
    const lines = indexText.split('\n')
    const commentIndex = lineCommentWith(lines, (line) => line.includes('getOrgId('))
    expect(commentIndex).toBeGreaterThan(0)
    lines[commentIndex] = '        const tradedOrgId = getOrgId(req)'
    const rise = (token: string) => `cell rose ${pins.plugin.ix[token]} -> ${pins.plugin.ix[token] + 1}: plugin.ix|${token}`
    expect(evaluateOverlay({ [IX]: lines.join('\n') }).problems).toEqual([
      rise('getOrgId('),
      rise('getOrgId'),
      `seal distance rose ${pins.seal.goes.ix.getOrgId} -> ${pins.seal.goes.ix.getOrgId + 1}: seal.goes.ix|getOrgId (no waiver path)`,
    ])
  })

  it('header trade: deleting an x-org-id comment and adding a real header read raises the literal code cell and the form cell', () => {
    const lines = indexText.split('\n')
    const onlyHeader = (line: string) => [...ADR_PLUGIN_TOKENS, ...AOI0_HELPER_TOKENS].filter((token) => line.includes(token)).join() === 'x-org-id'
    const commentIndex = lineCommentWith(lines, onlyHeader)
    expect(commentIndex).toBeGreaterThan(0)
    lines[commentIndex] = "        const tradedHeaderOrg = req.headers['x-org-id']"
    const { problems } = evaluateOverlay({ [IX]: lines.join('\n') })
    expect(problems).toEqual([
      `cell rose ${pins.plugin.ix['x-org-id']} -> ${pins.plugin.ix['x-org-id'] + 1}: plugin.ix|x-org-id`,
      `cell rose ${pins.forms.ix['x-org-id-any-case']} -> ${pins.forms.ix['x-org-id-any-case'] + 1}: forms.ix|x-org-id-any-case`,
    ])
  })

  it('H6(a) R2.3 trade: rewording the extractRequestedPunchOrgIdV1 comment and adding a call in a new route is red', () => {
    const lines = indexText.split('\n')
    const commentIndex = lineCommentWith(lines, (line) => line.includes('extractRequestedPunchOrgIdV1'))
    expect(commentIndex).toBeGreaterThan(0)
    lines[commentIndex] = lines[commentIndex].replace('extractRequestedPunchOrgIdV1', 'the punch selector helper')
    lines.push("router.get('/api/attendance/aoi-probe', (req, res) => res.json({ named: extractRequestedPunchOrgIdV1(req) }))")
    const token = 'extractRequestedPunchOrgIdV1'
    expect(evaluateOverlay({ [IX]: lines.join('\n') }).problems).toEqual([
      `cell rose ${pins.plugin.ix[token]} -> ${pins.plugin.ix[token] + 1}: plugin.ix|${token}`,
    ])
  })

  it('H6(a) trailing-comment trade: `foo() // getOrgId(req)` -> `foo(); getOrgId(req)` raises the code cells', () => {
    const problems = tradeProblems({ [IX]: `${indexText}\nfoo() // getOrgId(req)\n` }, { [IX]: `${indexText}\nfoo(); getOrgId(req)\n` })
    const rise = (token: string) => `cell rose ${pins.plugin.ix[token]} -> ${pins.plugin.ix[token] + 1}: plugin.ix|${token}`
    expect(problems).toEqual([
      rise('getOrgId('),
      rise('getOrgId'),
      `seal distance rose ${pins.seal.goes.ix.getOrgId} -> ${pins.seal.goes.ix.getOrgId + 1}: seal.goes.ix|getOrgId (no waiver path)`,
    ])
  })

  it('H6(a) `x /*` boundary trade: a mention on the line after `code /*` moved into code raises the code cells', () => {
    const problems = tradeProblems(
      { [IX]: `${indexText}\nlet aoiNote = 1 /* note\n * getOrgId(req)\n */\n` },
      { [IX]: `${indexText}\nlet aoiNote = 1 /* note */\ngetOrgId(req)\n\n` },
    )
    const rise = (token: string) => `cell rose ${pins.plugin.ix[token]} -> ${pins.plugin.ix[token] + 1}: plugin.ix|${token}`
    expect(problems).toEqual([
      rise('getOrgId('),
      rise('getOrgId'),
      `seal distance rose ${pins.seal.goes.ix.getOrgId} -> ${pins.seal.goes.ix.getOrgId + 1}: seal.goes.ix|getOrgId (no waiver path)`,
    ])
  })

  it('H6(a) a comment-only rise is informational: compare passes and the comment cell records it', () => {
    const { headPins, problems } = evaluateOverlay({ [IX]: `${indexText}\nfoo() // getOrgId(req) is mentioned here\n// and getOrgId(req) here\n` })
    expect(problems).toEqual([])
    expect(headPins.pluginComments.ix['getOrgId(']).toBe(pins.pluginComments.ix['getOrgId('] + 2)
    expect(headPins.plugin.ix).toEqual(pins.plugin.ix)
  })

  it('H6(a) a stale comment pin is caught by the unit check, not by compare', () => {
    const stale = clone(pins)
    stale.pluginComments = stale.pluginComments ?? { ix: {} }
    stale.pluginComments.ix['getOrgId('] = (stale.pluginComments.ix['getOrgId('] ?? 0) + 1
    const measured = ratchet.measure(repoRoot, pins.tokens, pins.exclusions)
    const seal = ratchet.measureSeal(repoRoot, pins.seal, pins.exclusions)
    expect(ratchet.diffPins(stale, measured, seal.goes).filter((line: string) => line.startsWith('pluginComments.ix'))).toHaveLength(1)
    expect(ratchet.evaluate({ source: ratchet.createSource(repoRoot), headPins: stale, base: { status: 'present', pins } }).problems).toEqual([])
  })

  it('H6(a) the lexer keeps strings, templates with ${} nesting and regex literals as code', () => {
    const text = [
      "const u = 'http://host/' + getOrgId(req)",
      'const t = `a ${ b ? "//" : `${x}//` } ${getOrgId(req)}`',
      'const r = /\\/*/.test(s); getOrgId(req)',
      'if (ok) /[//]/.test(s); getOrgId(req)', // a regex after `if (...)`: read as a division, `[` then `//` would open a comment
      'const d = a / b / getOrgId(req) // c',
      'const k = [/[/*]/, getOrgId(req)]',
      'const z = /[///]/.test(s) && getOrgId(req)', // a class holding `/`: closing the regex at the first `/` would leave `//`
      'const m = `line one /*',
      'getOrgId(req) */`',
      "const s = 'it\\'s // not a comment' + getOrgId(req)",
      '',
    ].join('\n')
    const measured = ratchet.measure(ratchet.createSource(repoRoot, { 'plugins/plugin-attendance/lib/aoi-lexer-probe.cjs': text }), pins.tokens, pins.exclusions)
    expect(measured.plugin.lib['getOrgId(']).toBe(pins.plugin.lib['getOrgId('] + 9)
    expect(measured.pluginComments.lib['getOrgId(']).toBe(pins.pluginComments.lib['getOrgId('])
    expect(measured.lexer.lib).toBe(pins.lexer.lib)
  })

  it('H6(a) a regex after `default`, `extends`, `for await (...)` or a TS non-null `!` division never hides code', () => {
    const lines = [
      'export default /[/*]/; export const pick = (req) => getOrgId(req) /* */',
      'const dead = () => class extends /[/*]/ {}; const live = (req) => getOrgId(req) /* */',
      'async function f(y) { for await (const x of y) /[/*]/.test(x); getOrgId(req) /* */ }',
      "const half = total! / 2; const s = '/'; const t = '//'; getOrgId(req)",
    ]
    const overlay = Object.fromEntries(lines.map((line, index) => [`plugins/plugin-attendance/lib/aoi-kw-${index}.cjs`, `${line}\n`]))
    const measured = ratchet.measure(ratchet.createSource(repoRoot, overlay), pins.tokens, pins.exclusions)
    expect(measured.plugin.lib['getOrgId(']).toBe(pins.plugin.lib['getOrgId('] + 4)
    expect(measured.pluginComments.lib['getOrgId(']).toBe(pins.pluginComments.lib['getOrgId('])
    expect(measured.lexer.lib).toBe(pins.lexer.lib)
  })

  it('H6(a) a `/` after `of`, `await` or `yield` (identifiers in CommonJS) is uncertain, so the rest of the file counts as code', () => {
    const lines = ['of', 'await', 'yield'].map((word) => `const ${word} = 4; const a = ${word} / 2; const s = '/'; const t = '//'; getOrgId(req)`)
    const overlay = Object.fromEntries(lines.map((line, index) => [`plugins/plugin-attendance/lib/aoi-ctx-${index}.cjs`, `${line}\n`]))
    const measured = ratchet.measure(ratchet.createSource(repoRoot, overlay), pins.tokens, pins.exclusions)
    expect(measured.plugin.lib['getOrgId(']).toBe(pins.plugin.lib['getOrgId('] + 3)
    expect(measured.lexer.lib).toBe(pins.lexer.lib + 3)
  })

  it('H6(a) an unterminated string or regex is uncertain, so a later comment counts as code', () => {
    const overlay = {
      'plugins/plugin-attendance/lib/aoi-unterminated-string.cjs': "const s = 'open\nfoo() // getOrgId(req)\n",
      'plugins/plugin-attendance/lib/aoi-unterminated-regex.cjs': 'const r = /open\nfoo() // getOrgId(req)\n',
    }
    const measured = ratchet.measure(ratchet.createSource(repoRoot, overlay), pins.tokens, pins.exclusions)
    expect(measured.lexer.lib).toBe(pins.lexer.lib + 2)
    expect(measured.plugin.lib['getOrgId(']).toBe(pins.plugin.lib['getOrgId('] + 2)
  })

  it('H6(a) an unbalanced closing bracket fails closed', () => {
    for (const text of ['const a = 1)\n', '}\nconst b = 2\n', 'const c = [1, 2])\n']) {
      expect(() => ratchet.measure(ratchet.createSource(repoRoot, { 'plugins/plugin-attendance/lib/aoi-unbalanced.cjs': text }), pins.tokens, pins.exclusions), text)
        .toThrow(/does not end in plain code/)
    }
  })

  it('H6(a) core cells ratchet on code too: a comment mention traded for code in a discovery file moves core and coreExtra', () => {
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
      `cell rose ${at('coreForms', 'x-tenant-id-any-case')} -> ${at('coreForms', 'x-tenant-id-any-case') + 1}: coreForms|${file}|x-tenant-id-any-case`,
    ])
  })

  it('H6(a) a seal stays entry is checked against function headers in code, not in comments', () => {
    const stay = pins.seal.stays.find((entry: { function?: string, text: string }) => entry.function === 'getOrgId' && entry.text.startsWith('const raw = '))
    const lines = indexText.split('\n')
    const at = lines.findIndex((line) => line.trim() === stay.text)
    expect(at).toBeGreaterThan(0)
    const [moved] = lines.splice(at, 1)
    lines.push('/*', 'function getOrgId(req) {', '*/', moved) // a fake header in a comment right above the moved read
    const { problems } = ratchet.measureSeal(ratchet.createSource(repoRoot, { [IX]: lines.join('\n') }), pins.seal, pins.exclusions)
    expect(problems).toEqual([`seal stays entry ${IX}:${lines.length} is not inside function getOrgId`])
  })

  it('H6(a) a // comment ends at any JS line terminator (CR, U+2028, U+2029), so code after one is code', () => {
    const text = 'foo() // a\rgetOrgId(req)\nfoo() // b\u2028getOrgId(req)\nfoo() // c\u2029getOrgId(req)\n'
    const measured = ratchet.measure(ratchet.createSource(repoRoot, { 'plugins/plugin-attendance/lib/aoi-terminators.cjs': text }), pins.tokens, pins.exclusions)
    expect(measured.plugin.lib['getOrgId(']).toBe(pins.plugin.lib['getOrgId('] + 3)
  })

  it('H6(a) the lexer fails closed on a file that ends inside a comment or template, and counts an ambiguous `/` as uncertain', () => {
    for (const text of ['const a = 1 /* open\n', 'const t = `open\n', 'const t = `${ open\n']) {
      expect(() => ratchet.measure(ratchet.createSource(repoRoot, { 'plugins/plugin-attendance/lib/aoi-eof.cjs': text }), pins.tokens, pins.exclusions), text)
        .toThrow(/does not end in plain code/)
    }
    const { problems } = evaluateOverlay({ [IX]: `${indexText}\nif (a) {} /x/.test(b) // getOrgId(req)\n` })
    expect(problems).toContain(`cell rose ${pins.lexer.ix} -> ${pins.lexer.ix + 1}: lexer|ix`)
    expect(problems).toContain(`cell rose ${pins.plugin.ix['getOrgId(']} -> ${pins.plugin.ix['getOrgId('] + 1}: plugin.ix|getOrgId(`)
  })
})

describe('AOI ratchet H6(b): spellings that moved no cell before round 2', () => {
  const at = (table: string, token: string) => (table === 'plugin' ? pins.plugin.ix[token] : pins.forms.ix[token]) ?? 0
  const spellings: Array<[string, string, string, string]> = [
    ['R2.1 optional-chained data read counts as .data.orgId', 'const aoiOrg = parsed.data?.orgId ?? resolvedOrgId', 'plugin', '.data.orgId'],
    ['optional-chained body read also counts as body.orgId', 'const aoiOrg = payload.body?.orgId', 'plugin', 'body.orgId'],
    ['R2.1 (req.query || {}).orgId', 'const aoiOrg = (req.query || {}).orgId', 'forms', 'parenthesized-request-orgId'],
    ['R2.1 (req.body || {}).orgId', 'const aoiOrg = (req.body || {}).orgId', 'forms', 'parenthesized-request-orgId'],
    ['?? and any fallback expression', 'const aoiOrg = (request.params ?? defaultsFor(user)).orgId', 'forms', 'parenthesized-request-orgId'],
    ['R2.1 nested destructuring', 'const { body: { orgId } } = req', 'forms', 'destructured-orgId'],
    ['R2.1 parenthesized right-hand side', 'const { orgId } = (req.body)', 'forms', 'destructured-orgId'],
    ['a line break between = and the right-hand side', 'const { orgId } =\n  req.body', 'forms', 'destructured-orgId'],
  ]
  for (const [label, line, table, token] of spellings) {
    it(`${label} moves ${table}.ix|${token}`, () => {
      const { problems } = evaluateOverlay({ [IX]: `${indexText}\n${line}\n` })
      expect(problems).toContain(`cell rose ${at(table, token)} -> ${at(table, token) + 1}: ${table}.ix|${token}`)
    })
  }
})

describe('AOI ratchet H6(d): the request-org helpers are counted tokens', () => {
  it('a new route calling resolveAttendanceRecordReadIdentity raises plugin.ix', () => {
    const token = 'resolveAttendanceRecordReadIdentity'
    const { problems } = evaluateOverlay({ [IX]: `${indexText}\nrouter.get('/api/attendance/aoi-probe-2', (req, res) => res.json(${token}(req)))\n` })
    expect(problems).toEqual([`cell rose ${pins.plugin.ix[token]} -> ${pins.plugin.ix[token] + 1}: plugin.ix|${token}`])
  })
})

describe('AOI ratchet (b): a disguised read stays in the seal', () => {
  it('a read disguised behind `/* */` or a leading `*` stays in the seal', () => {
    const overlay = { 'plugins/plugin-attendance/index.cjs': `${indexText}\n/* x */ const a = getOrgId(req)\nconst b = 1\n  * getOrgId(req)\n` }
    expect(evaluateOverlay(overlay).problems).toContain(
      `seal distance rose ${pins.seal.goes.ix.getOrgId} -> ${pins.seal.goes.ix.getOrgId + 2}: seal.goes.ix|getOrgId (no waiver path)`,
    )
  })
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

  it('C10: moving route reads into seal.stays lowers seal.goes, changes no cell, and is red without a seal waiver', () => {
    const { headPins, problems } = evaluateOverlay({}, withMoved())
    expect(headPins.seal.goes.ix['query.orgId']).toBe(0)
    expect(headPins.plugin).toEqual(pins.plugin)
    expect(problems).toEqual([`seal stays entry added without a seal waiver: ix plugins/plugin-attendance/index.cjs "${routeRead}"`])
  })

  it('a seal waiver with the exact line and a long enough reason accepts it; a short reason does not', () => {
    const head = withMoved()
    head.sealWaivers = [{ file: moved.file, text: routeRead, reason: 'reviewed: these schema inputs are forwarded, not chosen' }]
    expect(evaluateOverlay({}, head).problems).toEqual([])
    head.sealWaivers = [{ file: moved.file, text: routeRead, reason: 'too short' }]
    expect(evaluateOverlay({}, head).problems).toEqual([`seal waiver reason shorter than 30 characters: ix plugins/plugin-attendance/index.cjs "${routeRead}"`])
  })

  it('raising the count of an existing stays entry is an addition', () => {
    const base = clone(pins)
    base.seal.stays = [...base.seal.stays, { ...moved, count: 17 }]
    const problems = ratchet.compareWithBase({ basePins: base, headPins: withMoved(), measured: ratchet.measure(repoRoot, pins.tokens), sealGoes: pins.seal.goes })
    expect(problems).toEqual([`seal stays entry added without a seal waiver: ix plugins/plugin-attendance/index.cjs "${routeRead}"`])
  })

  it('a seal waiver must anchor to a code line of its file', () => {
    const fake = { ...moved, text: 'const notInTheSource = req.query.orgId', count: 1 }
    const head = clone(pins)
    head.seal.stays = [...head.seal.stays, fake]
    head.sealWaivers = [{ file: fake.file, text: fake.text, reason: 'reviewed: a line that does not exist in the source' }]
    const problems = ratchet.compareWithBase({
      basePins: pins, headPins: head, measured: ratchet.measure(repoRoot, pins.tokens), sealGoes: pins.seal.goes, sealSource: ratchet.createSource(repoRoot),
    })
    expect(problems).toEqual([`seal waiver not anchored to a code line: ix plugins/plugin-attendance/index.cjs "${fake.text}"`])
  })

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
  })
})

describe('AOI ratchet: merge-base comparison', () => {
  const base = {
    tokens: { plugin: ['getOrgId(', 'body?.orgId'], core: ["'default'"], coreExtra: ['getOrgId('], discovery: ["'default'"], forms: ['bracket-orgId'], discoveryForms: ['bracket-orgId'] },
    plugin: { ix: { 'getOrgId(': 5, 'body?.orgId': 1 }, lib: { 'getOrgId(': 0, 'body?.orgId': 3 }, rest: { 'getOrgId(': 0, 'body?.orgId': 0 } },
    forms: { ix: { 'bracket-orgId': 0 }, lib: { 'bracket-orgId': 0 }, rest: { 'bracket-orgId': 0 } },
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
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([
      'cell rose 3 -> 4: plugin.lib|body?.orgId',
    ])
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
    head.forms.lib['bracket-orgId'] = 2
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([
      'cell rose 0 -> 2: forms.lib|bracket-orgId',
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

  it('removing a token or a form from a list is red unless waived', () => {
    const head = clone(base)
    head.tokens.plugin = ['getOrgId(']
    head.tokens.forms = []
    head.tokens.discoveryForms = []
    delete (head.plugin.ix as Record<string, number>)['body?.orgId']
    delete (head.plugin.lib as Record<string, number>)['body?.orgId']
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([
      'token removed from the plugin list: body?.orgId',
      'token removed from the forms list: bracket-orgId',
      'token removed from the discoveryForms list: bracket-orgId',
    ])
    head.waivers = [
      { cell: 'tokens|plugin|body?.orgId', from: 'listed', to: 'removed', lines: ['n/a'], reason: 'reviewed removal' },
      { cell: 'tokens|forms|bracket-orgId', from: 'listed', to: 'removed', lines: ['n/a'], reason: 'reviewed removal' },
      { cell: 'tokens|discoveryForms|bracket-orgId', from: 'listed', to: 'removed', lines: ['n/a'], reason: 'reviewed removal' },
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
  })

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

  it('H6: a base pin file with another schema fails closed with a values-free reason', () => {
    for (const schema of [2, 4]) {
      const result = ratchet.evaluate({ source: ratchet.createSource(repoRoot), headPins: pins, base: { status: 'present', pins: { ...clone(pins), schema } } })
      expect(result.problems, `schema ${schema}`).toEqual([
        `the base pin file has schema ${schema} and this ratchet reads schema ${ratchet.PIN_SCHEMA}; counts are not comparable across schemas, failing closed`,
      ])
      expect(result.bootstrap).toBe(false)
    }
    expect(ratchet.PIN_SCHEMA).toBe(3)
  })

  it('H6: a HEAD pin file with another schema is a problem even when the base bootstraps', () => {
    const result = ratchet.evaluate({ source: ratchet.createSource(repoRoot), headPins: { ...clone(pins), schema: 2 }, base: { status: 'absent' } })
    expect(result.problems).toEqual([`the HEAD pin file has schema 2; this ratchet reads schema ${ratchet.PIN_SCHEMA}`])
  })

  it('real git: an object that is not in the repository is an error, not an absent file', () => {
    const result = ratchet.readBasePins('0000000000000000000000000000000000000001', ratchet.defaultGit(repoRoot))
    expect(result.status).toBe('error')
  })
})
