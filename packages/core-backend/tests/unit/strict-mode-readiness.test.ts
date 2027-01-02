/**
 * MO-S1 readiness, the switches section: each switch is answered by the parser the running code uses, the manifest's
 * activation rule agrees with that parser for every value tried, and the report carries no value.
 */
import { SAMPLE_PLUGIN_CASES } from '../org-isolation/manifests/matrix-expectations'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// The operator manifest is plain JavaScript outside this package.
import { countListEntries, GLOBAL_HISTORY_FLAG_BY_KEY, isActivatedIn } from '../../../../scripts/ops/global-history-flag-manifest.mjs'
import { shouldAutoLinkEmail, shouldAutoProvision, shouldRequireGrant } from '../../src/auth/dingtalk-account-admission-flags'
import { isDingTalkContainerLoginEnabled } from '../../src/auth/dingtalk-container-login-flag'
import { isSecurityActionProofEnabled } from '../../src/auth/security-action-proof-flag'
import { isPlmEnabled } from '../../src/config/product-mode'
import { isDirectoryDeprovisionEnabled } from '../../src/directory/deprovision-flag'
import { readDingTalkAllowedCorpIds } from '../../src/integrations/dingtalk/runtime-policy'
import { readStrictModeReadiness } from '../../src/org/strict-mode-readiness'
import { readClosedSurfaces } from '../../src/org/strict-mode-surface-gate'
import { isOrgPinEnabled } from '../../src/services/approval-instance-readability'
import { isMetricsStreamEnabled } from '../../src/services/metrics-stream-flag'

const KEYS = [
  'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED', 'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED',
  'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED', 'DINGTALK_AUTH_AUTO_LINK_EMAIL', 'DINGTALK_AUTH_AUTO_PROVISION',
  'DINGTALK_AUTH_REQUIRE_GRANT', 'ENABLE_PLM',
  'RBAC_BYPASS', 'ENABLE_METRICS_STREAM', 'DIRECTORY_DEPROVISION_ENABLED', 'APPROVAL_S1_ORG_PIN_ENABLED',
  'DINGTALK_CONTAINER_LOGIN_ENABLED', 'SECURITY_ACTION_PROOF_ENABLED',
]
const ENV = [...KEYS, 'PRODUCT_MODE', 'DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY', 'DINGTALK_CORP_ID', 'DINGTALK_ALLOWED_CORP_IDS']
const VALUES = [undefined, '', 'true', 'TRUE', ' true ', '1', 'yes', 'on', 'enabled', 'false', '0', 'no', 'off', 'disabled', 'maybe']

const saved: Record<string, string | undefined> = {}
const setEnv = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value }

beforeEach(() => {
  for (const key of ENV) { saved[key] = process.env[key]; delete process.env[key] }
})
afterEach(() => {
  for (const key of ENV) setEnv(key, saved[key])
})

type Row = Record<string, unknown>
const byId = { complete: true, keys: ['id'] }
const perOrganization = { complete: true, keys: ['name', 'org_id'] }
/** `connections`: what the sign-in selection returns, by application key. `saved`: the web selection row.
 *  `movedToStrict`: connection ids moved to strict DingTalk login. `groupIndexes`: the unique indexes of the member
 *  groups, as they are once the older one is gone when left out. */
function reads(options: { connections?: Record<string, Row[]>; bound?: boolean; admins?: string; saved?: Row; movedToStrict?: string[]; groupIndexes?: readonly Row[] } = {}) {
  return vi.fn(async (sql: string, params?: unknown[]) => {
    if (/FROM directory_web_login/.test(sql)) return { rows: options.saved ? [options.saved] : [] }
    if (/FROM directory_integrations/.test(sql)) return { rows: options.connections?.[String(params?.[0])] ?? [] }
    if (/FROM org_directory_sources/.test(sql)) return { rows: options.bound ? [{ found: 1 }] : [] }
    if (/to_regclass\('directory_connection_login_scope'\)/.test(sql)) return { rows: [{ present: options.movedToStrict !== undefined }] }
    if (/FROM directory_connection_login_scope/.test(sql)) return { rows: options.movedToStrict?.includes(String(params?.[0])) ? [{ found: 1 }] : [] }
    if (/FROM users u/.test(sql)) return { rows: [{ count: options.admins ?? '0' }] }
    if (/to_regclass\('platform_member_groups'\)/.test(sql)) return { rows: [...options.groupIndexes ?? [byId, perOrganization]] }
    throw new Error(`unexpected statement: ${sql}`)
  })
}

/** Every requirement met, on the exact literals. */
function satisfy(): void {
  process.env.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED = 'true'
  process.env.DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED = 'true'
  process.env.EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED = 'true'
  process.env.DINGTALK_AUTH_REQUIRE_GRANT = 'true'
  process.env.ENABLE_PLM = 'false'
}

/** What a server with the gate in front of everything says. */
const closed = { ...readClosedSurfaces(undefined), gateMounted: true, met: true }

const item = async (key: string) => (await readStrictModeReadiness(reads())).switches.find(entry => entry.key === key)!

describe('MO-S1 readiness: switches', () => {
  it('lists every switch once, with the requirement it must meet', async () => {
    const report = await readStrictModeReadiness(reads())
    expect(Object.fromEntries(report.switches.map(entry => [entry.key, entry.requirement]))).toEqual({
      MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED: 'on',
      DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED: 'on',
      EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED: 'on',
      DINGTALK_AUTH_AUTO_LINK_EMAIL: 'off',
      DINGTALK_AUTH_AUTO_PROVISION: 'off',
      DINGTALK_AUTH_REQUIRE_GRANT: 'on',
      ENABLE_PLM: 'off',
      RBAC_BYPASS: 'unset',
      ENABLE_METRICS_STREAM: 'off',
      DIRECTORY_DEPROVISION_ENABLED: 'report-only',
      APPROVAL_S1_ORG_PIN_ENABLED: 'report-only',
      DINGTALK_CONTAINER_LOGIN_ENABLED: 'report-only',
      SECURITY_ACTION_PROOF_ENABLED: 'report-only',
    })
    expect(report.switches).toHaveLength(KEYS.length)
  })

  it('is ready on the exact literals and not ready with nothing set', async () => {
    expect((await readStrictModeReadiness(reads())).ready).toBe(false)
    satisfy()
    const report = await readStrictModeReadiness(reads(), true, [], closed)
    expect(report.switches.filter(entry => !entry.met)).toEqual([])
    expect(report.ready).toBe(true)
  })

  it('is not ready while the DingTalk login permission is not required, whatever else is met', async () => {
    satisfy()
    for (const value of [undefined, '', 'false', '0', 'maybe']) {
      setEnv('DINGTALK_AUTH_REQUIRE_GRANT', value)
      const report = await readStrictModeReadiness(reads(), true, [], closed)
      expect([value, report.ready, report.switches.filter(entry => !entry.met)]).toEqual([
        value, false, [{ key: 'DINGTALK_AUTH_REQUIRE_GRANT', reading: 'off', requirement: 'on', met: false }],
      ])
    }
  })

  it('is not ready while nobody looked at the closed surfaces, or something ahead of the gate serves one', async () => {
    satisfy()
    const unseen = await readStrictModeReadiness(reads())
    expect(unseen).toMatchObject({ ready: false, closedSurfaces: { gateMounted: false, met: false } })
    const open = { ...closed, servedBeforeGate: ['/api/views'], met: false }
    expect(await readStrictModeReadiness(reads(), true, [], open)).toMatchObject({ ready: false, closedSurfaces: open })
  })

  // Two questions, each with its own answer: what is missing and what is still there are not the same work.
  it.each([
    ['the older index over all names is there', [byId, perOrganization, { complete: true, keys: ['name'] }], true, false],
    ['what is left of the older index is not valid or covers some rows only', [byId, perOrganization, { complete: false, keys: ['name'] }], true, false],
    ['an index over the lower case of all names is there', [byId, perOrganization, { complete: true, keys: ['lower(name)'] }], true, false],
    ['the index that keeps the names of an organization apart is not valid or covers some rows only', [byId, { ...perOrganization, complete: false }], false, true],
    ['nothing keeps the names of an organization apart', [byId], false, true],
    ['only the older index is there', [byId, { complete: true, keys: ['name'] }], false, false],
    ['there is no such table', [], false, true],
  ] as const)('is not ready while %s', async (_what, groupIndexes, uniquePerOrganization, olderIndexRemoved) => {
    satisfy()
    expect(await readStrictModeReadiness(reads(), true, [], closed))
      .toMatchObject({ ready: true, memberGroupNamesPerOrganization: { uniquePerOrganization: true, olderIndexRemoved: true, met: true } })
    expect(await readStrictModeReadiness(reads({ groupIndexes }), true, [], closed))
      .toMatchObject({ ready: false, memberGroupNamesPerOrganization: { uniquePerOrganization, olderIndexRemoved, met: false } })
  })

  it.each(Object.keys(SAMPLE_PLUGIN_CASES))('an active %s blocks strict mode', async name => {
    satisfy()
    const normal = ['plugin-attendance', 'plugin-integration-core']
    expect(await readStrictModeReadiness(reads(), true, normal, closed)).toMatchObject({ ready: true, pluginsToDisable: [] })
    const report = await readStrictModeReadiness(reads(), true, [...normal, name], closed)
    expect(report.ready).toBe(false)
    expect(report.activePlugins).toEqual([...normal, name].sort())
    expect(report.pluginsToDisable).toEqual([name])
  })

  const parsers: Array<[string, () => boolean]> = [
    ['DINGTALK_AUTH_AUTO_LINK_EMAIL', shouldAutoLinkEmail],
    ['DINGTALK_AUTH_AUTO_PROVISION', shouldAutoProvision],
    ['DINGTALK_AUTH_REQUIRE_GRANT', shouldRequireGrant],
    ['ENABLE_PLM', () => isPlmEnabled()],
    ['DIRECTORY_DEPROVISION_ENABLED', isDirectoryDeprovisionEnabled],
    ['APPROVAL_S1_ORG_PIN_ENABLED', () => isOrgPinEnabled()],
    ['DINGTALK_CONTAINER_LOGIN_ENABLED', () => isDingTalkContainerLoginEnabled()],
    ['ENABLE_METRICS_STREAM', () => isMetricsStreamEnabled()],
    ['SECURITY_ACTION_PROOF_ENABLED', () => isSecurityActionProofEnabled()],
  ]
  for (const [key, parser] of parsers) {
    it(`${key}: the report and the manifest answer what its own parser answers`, async () => {
      for (const value of VALUES) {
        setEnv(key, value)
        const enabled = parser()
        const entry = await item(key)
        expect(entry.reading !== 'off', `${key}=${JSON.stringify(value)}`).toBe(enabled)
        expect(isActivatedIn(GLOBAL_HISTORY_FLAG_BY_KEY[key], { [key]: value }), `manifest ${key}=${JSON.stringify(value)}`).toBe(enabled)
      }
    })
  }

  it('ENABLE_PLM under every product mode: the manifest answers what the parser answers', () => {
    for (const mode of [undefined, 'platform', 'plm-workbench', 'attendance', 'attendance-focused', 'Attendance']) {
      for (const value of VALUES) {
        setEnv('PRODUCT_MODE', mode)
        setEnv('ENABLE_PLM', value)
        expect(isActivatedIn(GLOBAL_HISTORY_FLAG_BY_KEY.ENABLE_PLM, { ENABLE_PLM: value, PRODUCT_MODE: mode }), `${mode} ${value}`)
          .toBe(isPlmEnabled())
      }
    }
  })

  it('DINGTALK_ALLOWED_CORP_IDS: the manifest counts what the runtime reads', () => {
    for (const value of ['', 'a', 'a,b', 'a b', ' a ,, b\ta\nc ', 'a,a a', ' , ']) {
      process.env.DINGTALK_ALLOWED_CORP_IDS = value
      expect(countListEntries(value, GLOBAL_HISTORY_FLAG_BY_KEY.DINGTALK_ALLOWED_CORP_IDS.listEncoding), JSON.stringify(value))
        .toBe(readDingTalkAllowedCorpIds().length)
    }
  })

  it('classes a value without returning it', async () => {
    process.env.DINGTALK_AUTH_AUTO_LINK_EMAIL = 'yes'
    process.env.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED = 'TRUE'
    process.env.EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED = 'TRUE'
    expect((await item('DINGTALK_AUTH_AUTO_LINK_EMAIL')).reading).toBe('loose-true')
    expect((await item('MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED')).reading).toBe('loose-true')
    // Its parser takes the exact literal only, so this one is off.
    expect((await item('EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED')).reading).toBe('off')
    expect((await item('ENABLE_PLM')).reading).toBe('default-on')
    for (const entry of (await readStrictModeReadiness(reads())).switches) {
      expect(Object.keys(entry).sort()).toEqual(['key', 'met', 'reading', 'requirement'])
    }
  })

  it('reports a switch that must be on as unmet while it is off, and as met once it is on', async () => {
    for (const key of [
      'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED', 'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED',
      'DINGTALK_AUTH_REQUIRE_GRANT',
    ]) {
      expect(await item(key), key).toEqual({ key, reading: 'off', requirement: 'on', met: false })
      process.env[key] = 'true'
      expect(await item(key), key).toEqual({ key, reading: 'exact-true', requirement: 'on', met: true })
      delete process.env[key]
    }
  })

  it('reports a switch that must be off as unmet while it is on, and as met once it is off', async () => {
    for (const key of ['DINGTALK_AUTH_AUTO_LINK_EMAIL', 'DINGTALK_AUTH_AUTO_PROVISION', 'ENABLE_PLM', 'ENABLE_METRICS_STREAM']) {
      process.env[key] = 'true'
      expect(await item(key), key).toEqual({ key, reading: 'exact-true', requirement: 'off', met: false })
      process.env[key] = 'false'
      expect(await item(key), key).toEqual({ key, reading: 'off', requirement: 'off', met: true })
      delete process.env[key]
    }
  })

  it('reads the exact literal true as exact-true, for every switch', async () => {
    for (const key of KEYS) {
      process.env[key] = 'true'
      expect((await item(key)).reading, key).toBe('exact-true')
      delete process.env[key]
    }
  })

  it('RBAC_BYPASS must be unset, whatever it is set to', async () => {
    for (const value of ['true', 'false', '1']) {
      process.env.RBAC_BYPASS = value
      expect((await item('RBAC_BYPASS')).met, value).toBe(false)
    }
    for (const value of [undefined, '']) {
      setEnv('RBAC_BYPASS', value)
      expect((await item('RBAC_BYPASS')).met).toBe(true)
    }
  })
})

describe('MO-S1 readiness: sign-in applications and platform administrators', () => {
  const connection = { id: 'c1', org_id: 'org-a', corp_id: 'corp-a', status: 'active' }
  const none = { configured: false, resolvesToOneBoundSource: false }
  const resolved = { configured: true, resolvesToOneBoundSource: true }
  const unresolved = { configured: true, resolvesToOneBoundSource: false }
  /** The directory's saved web sign-in application, as readDirectoryWebLogin selects it. */
  const saved = {
    integration_id: 'c1', revision: 'r1', redirect_uri: 'https://example.test/login/dingtalk/callback', corp_id: 'corp-a',
    app_key: 'web-app', status: 'active', has_secret: true, secret: null, matches: true,
  }

  it('asks nothing of a deployment without a DingTalk application', async () => {
    satisfy()
    const query = reads()
    const report = await readStrictModeReadiness(query)
    expect(report.loginSource).toEqual({ webSelection: none, environment: none, met: true })
    expect(query.mock.calls.some(([sql]) => /FROM directory_integrations/.test(sql) && !/directory_web_login/.test(sql))).toBe(false)
  })

  const environment: Array<[string, Row[], boolean, boolean]> = [
    ['one active connection of a bound source', [connection], true, true],
    ['one connection whose source is not bound', [connection], false, false],
    ['no connection', [], true, false],
    ['two connections', [connection, { ...connection, id: 'c2' }], true, false],
    ['a connection that is not active', [{ ...connection, status: 'inactive' }], true, false],
  ]
  for (const [name, connections, bound, resolves] of environment) {
    it(`the environment's application, ${name}: ${resolves ? 'resolves' : 'blocks'}`, async () => {
      satisfy()
      process.env.DINGTALK_APP_KEY = 'env-app'
      const report = await readStrictModeReadiness(reads({ connections: { 'env-app': connections }, bound }), true, [], closed)
      expect(report.loginSource).toEqual({ webSelection: none, environment: resolves ? resolved : unresolved, met: resolves })
      expect(report.ready).toBe(resolves)
      expect(JSON.stringify(report)).not.toMatch(/corp-a|org-a|c1|env-app/)
    })
  }

  const web: Array<[string, Row, Row[], boolean]> = [
    ['resolves to its own bound connection', saved, [connection], true],
    ['shares the application with a second connection', saved, [connection, { ...connection, id: 'c2' }], false],
    ['resolves to another connection', saved, [{ ...connection, id: 'c9' }], false],
    ['is refused at sign-in (connection inactive)', { ...saved, status: 'inactive' }, [connection], false],
  ]
  for (const [name, row, connections, resolves] of web) {
    it(`the saved web application ${name}: ${resolves ? 'resolves' : 'blocks'}, with no environment application`, async () => {
      satisfy()
      const report = await readStrictModeReadiness(reads({ saved: row, connections: { 'web-app': connections }, bound: true }), true, [], closed)
      expect(report.loginSource).toEqual({ webSelection: resolves ? resolved : unresolved, environment: none, met: resolves })
      expect(report.ready).toBe(resolves)
      expect(JSON.stringify(report)).not.toMatch(/corp-a|org-a|web-app|example\.test/)
    })
  }

  it('checks the environment application too when a web application is saved: in-app sign-in still uses it', async () => {
    satisfy()
    process.env.DINGTALK_APP_KEY = 'env-app'
    const report = await readStrictModeReadiness(reads({ saved, connections: { 'web-app': [connection] }, bound: true }))
    expect(report.loginSource).toEqual({ webSelection: resolved, environment: unresolved, met: false })
  })

  it('compares the enterprise with the source key folded to lower case', async () => {
    process.env.DINGTALK_APP_KEY = 'env-app'
    const query = reads({ connections: { 'env-app': [{ ...connection, corp_id: 'Corp-A' }] }, bound: true })
    await readStrictModeReadiness(query)
    const bound = query.mock.calls.find(([sql]) => /FROM org_directory_sources/.test(sql))!
    expect(bound[0]).toContain('tenant_key = lower($2)')
    expect(bound[1]).toEqual(['org-a', 'Corp-A'])
  })

  it('does not resolve an application whose enterprise the allowlist refuses', async () => {
    satisfy()
    process.env.DINGTALK_APP_KEY = 'env-app'
    process.env.DINGTALK_ALLOWED_CORP_IDS = 'corp-other'
    const report = await readStrictModeReadiness(reads({ connections: { 'env-app': [connection] }, bound: true }))
    expect(report.loginSource).toEqual({ webSelection: none, environment: unresolved, met: false })
  })

  it('does not resolve a connection moved to strict DingTalk login, which this build does not sign in', async () => {
    satisfy()
    process.env.DINGTALK_APP_KEY = 'env-app'
    const moved = await readStrictModeReadiness(reads({ saved, connections: { 'env-app': [connection], 'web-app': [connection] }, bound: true, movedToStrict: ['c1'] }))
    expect(moved.loginSource).toEqual({ webSelection: unresolved, environment: unresolved, met: false })
    const other = await readStrictModeReadiness(reads({ saved, connections: { 'env-app': [connection], 'web-app': [connection] }, bound: true, movedToStrict: ['c2'] }))
    expect(other.loginSource).toEqual({ webSelection: resolved, environment: resolved, met: true })
  })

  it('does not resolve a saved web application whose secret cannot be read', async () => {
    satisfy()
    const report = await readStrictModeReadiness(reads({ saved: { ...saved, secret: 'enc:not-decryptable' }, connections: { 'web-app': [connection] }, bound: true }))
    expect(report.loginSource).toEqual({ webSelection: unresolved, environment: none, met: false })
  })

  it('does not resolve when the two names of the application disagree', async () => {
    satisfy()
    process.env.DINGTALK_CLIENT_ID = 'env-app'
    const connections = { 'env-app': [connection], 'other-app': [connection] }
    process.env.DINGTALK_APP_KEY = 'env-app'
    expect((await readStrictModeReadiness(reads({ connections, bound: true }))).loginSource.environment).toEqual(resolved)
    process.env.DINGTALK_APP_KEY = 'other-app'
    expect((await readStrictModeReadiness(reads({ connections, bound: true }))).loginSource.environment).toEqual(unresolved)
  })

  it('asks for an active organization only where there is an organization registry', async () => {
    process.env.DINGTALK_APP_KEY = 'env-app'
    const statements = async (registry: boolean) => {
      const query = reads({ connections: { 'env-app': [connection] }, bound: true })
      await readStrictModeReadiness(query, registry)
      const texts = query.mock.calls.map(([sql]) => sql)
      return [texts.find(sql => /FROM org_directory_sources/.test(sql))!, texts.find(sql => /FROM users u/.test(sql))!]
    }
    for (const sql of await statements(true)) expect(sql).toMatch(/\borgs o\b[\s\S]*o\.status = 'active'/)
    for (const sql of await statements(false)) expect(sql).not.toMatch(/\borgs\b/)
  })

  it('counts platform administrators without an organization without blocking on them', async () => {
    satisfy()
    const report = await readStrictModeReadiness(reads({ admins: '2' }), true, [], closed)
    expect(report.platformAdministratorsWithoutOrganization).toBe(2)
    expect(report.ready).toBe(true)
  })
})
