import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// AOI-0 ratchet and discovery guard (ADR census-and-adr v3.1 §1.2). The pins live in
// attendance-org-isolation-ratchet.pins.json beside this file; the counting and the merge-base
// comparison live in scripts/ops/attendance-org-isolation-ratchet.mjs (also run by the workflow
// attendance-org-isolation-ratchet.yml with full history).

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const scriptPath = fileURLToPath(new URL('../../../../scripts/ops/attendance-org-isolation-ratchet.mjs', import.meta.url))
const ratchet = await import('../../../../scripts/ops/attendance-org-isolation-ratchet.mjs')
const pins = JSON.parse(readFileSync(new URL('./attendance-org-isolation-ratchet.pins.json', import.meta.url), 'utf8'))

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

describe('AOI ratchet: pins equal the source, cell by cell', () => {
  const measured = ratchet.measure(repoRoot, pins.tokens)
  const seal = ratchet.measureSeal(repoRoot, pins.seal)

  it('uses the ADR token lists (23 plugin x 2 groups, 15 core, 13 discovery) plus the core getOrgId( row', () => {
    expect(pins.tokens.plugin).toEqual(ADR_PLUGIN_TOKENS)
    expect(pins.tokens.core).toEqual(ADR_CORE_TOKENS)
    expect(pins.tokens.discovery).toEqual(ADR_DISCOVERY_TOKENS)
    expect(pins.tokens.coreExtra).toEqual(['getOrgId('])
    expect(pins.seal.tokens).toEqual(['body?.orgId', 'query?.orgId', 'body.orgId', 'query.orgId', '.tenantId', 'getOrgId'])
  })

  it('every plugin, core and coreExtra cell, the discovery set and the seal distances equal the pins', () => {
    const differences = ratchet.diffPins(pins, measured, seal.goes)
    expect(differences, 'update the pin file in the same change (cells only go down; a rise needs a waiver)').toEqual([])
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

  it('carries no waiver at introduction', () => {
    expect(pins.waivers).toEqual([])
  })
})

describe('AOI ratchet: merge-base comparison', () => {
  const base = {
    tokens: { plugin: ['getOrgId(', 'body?.orgId'], core: ["'default'"], coreExtra: ['getOrgId('], discovery: ["'default'"] },
    plugin: { ix: { 'getOrgId(': 5, 'body?.orgId': 1 }, lib: { 'getOrgId(': 0, 'body?.orgId': 3 } },
    core: { 'routes/a.ts': { "'default'": 2 } },
    coreExtra: { 'routes/a.ts': {} },
    discovery: ['routes/a.ts'],
    waivers: [],
  }
  const clone = (value: unknown) => JSON.parse(JSON.stringify(value))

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

  it('a core file joining the discovery set is red (and so are its cells)', () => {
    const head = clone(base)
    head.discovery = ['routes/a.ts', 'routes/b.ts']
    head.core['routes/b.ts'] = { "'default'": 1 }
    head.coreExtra['routes/b.ts'] = {}
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([
      'core file joined the discovery set: routes/b.ts',
      "cell rose 0 -> 1: core|routes/b.ts|'default'",
    ])
  })

  it('removing a token from a list is red unless waived', () => {
    const head = clone(base)
    head.tokens.plugin = ['getOrgId(']
    delete head.plugin.ix['body?.orgId']
    delete head.plugin.lib['body?.orgId']
    expect(ratchet.compareWithBase({ basePins: base, headPins: head, measured: head })).toEqual([
      'token removed from the plugin list: body?.orgId',
    ])
    head.waivers = [{ cell: 'tokens|plugin|body?.orgId', from: 'listed', to: 'removed', lines: ['n/a'], reason: 'reviewed removal' }]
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
