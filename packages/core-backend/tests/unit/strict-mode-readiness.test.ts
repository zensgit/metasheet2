/**
 * MO-S1 readiness, the switches section: each switch is answered by the parser the running code uses, the manifest's
 * activation rule agrees with that parser for every value tried, and the report carries no value.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// The operator manifest is plain JavaScript outside this package.
import { GLOBAL_HISTORY_FLAG_BY_KEY, isActivated } from '../../../../scripts/ops/global-history-flag-manifest.mjs'
import { shouldAutoLinkEmail, shouldAutoProvision } from '../../src/auth/dingtalk-account-admission-flags'
import { isDingTalkContainerLoginEnabled } from '../../src/auth/dingtalk-container-login-flag'
import { isPlmEnabled } from '../../src/config/product-mode'
import { isDirectoryDeprovisionEnabled } from '../../src/directory/deprovision-flag'
import { readStrictModeReadiness } from '../../src/org/strict-mode-readiness'
import { isOrgPinEnabled } from '../../src/services/approval-instance-readability'
import { isMetricsStreamEnabled } from '../../src/services/metrics-stream-flag'

const KEYS = [
  'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED', 'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED',
  'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED', 'DINGTALK_AUTH_AUTO_LINK_EMAIL', 'DINGTALK_AUTH_AUTO_PROVISION', 'ENABLE_PLM',
  'RBAC_BYPASS', 'ENABLE_METRICS_STREAM', 'DIRECTORY_DEPROVISION_ENABLED', 'APPROVAL_S1_ORG_PIN_ENABLED',
  'DINGTALK_CONTAINER_LOGIN_ENABLED',
]
const ENV = [...KEYS, 'PRODUCT_MODE', 'DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY', 'DINGTALK_CORP_ID']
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
function reads(options: { connections?: Row[]; bound?: boolean; admins?: string } = {}) {
  return vi.fn(async (sql: string) => {
    if (/FROM directory_integrations/.test(sql)) return { rows: options.connections ?? [] }
    if (/FROM org_directory_sources/.test(sql)) return { rows: options.bound ? [{ found: 1 }] : [] }
    if (/FROM users u/.test(sql)) return { rows: [{ count: options.admins ?? '0' }] }
    throw new Error(`unexpected statement: ${sql}`)
  })
}

/** Every requirement met, on the exact literals. */
function satisfy(): void {
  process.env.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED = 'true'
  process.env.DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED = 'true'
  process.env.EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED = 'true'
  process.env.ENABLE_PLM = 'false'
}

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
      ENABLE_PLM: 'off',
      RBAC_BYPASS: 'unset',
      ENABLE_METRICS_STREAM: 'off',
      DIRECTORY_DEPROVISION_ENABLED: 'report-only',
      APPROVAL_S1_ORG_PIN_ENABLED: 'report-only',
      DINGTALK_CONTAINER_LOGIN_ENABLED: 'report-only',
    })
    expect(report.switches).toHaveLength(KEYS.length)
  })

  it('is ready on the exact literals and not ready with nothing set', async () => {
    expect((await readStrictModeReadiness(reads())).ready).toBe(false)
    satisfy()
    const report = await readStrictModeReadiness(reads())
    expect(report.switches.filter(entry => !entry.met)).toEqual([])
    expect(report.ready).toBe(true)
  })

  const parsers: Array<[string, () => boolean]> = [
    ['DINGTALK_AUTH_AUTO_LINK_EMAIL', shouldAutoLinkEmail],
    ['DINGTALK_AUTH_AUTO_PROVISION', shouldAutoProvision],
    ['ENABLE_PLM', () => isPlmEnabled()],
    ['DIRECTORY_DEPROVISION_ENABLED', isDirectoryDeprovisionEnabled],
    ['APPROVAL_S1_ORG_PIN_ENABLED', () => isOrgPinEnabled()],
    ['DINGTALK_CONTAINER_LOGIN_ENABLED', () => isDingTalkContainerLoginEnabled()],
    ['ENABLE_METRICS_STREAM', () => isMetricsStreamEnabled()],
  ]
  for (const [key, parser] of parsers) {
    it(`${key}: the report and the manifest answer what its own parser answers`, async () => {
      for (const value of VALUES) {
        setEnv(key, value)
        const enabled = parser()
        const entry = await item(key)
        expect(entry.reading !== 'off', `${key}=${JSON.stringify(value)}`).toBe(enabled)
        expect(isActivated(GLOBAL_HISTORY_FLAG_BY_KEY[key], value), `manifest ${key}=${JSON.stringify(value)}`).toBe(enabled)
      }
    })
  }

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

describe('MO-S1 readiness: sign-in application and platform administrators', () => {
  const connection = { id: 'c1', org_id: 'org-a', corp_id: 'corp-a', status: 'active' }

  it('asks nothing of a deployment without a DingTalk application', async () => {
    satisfy()
    const query = reads()
    const report = await readStrictModeReadiness(query)
    expect(report.loginSource).toEqual({ appConfigured: false, resolvesToOneBoundSource: false, met: true })
    expect(query.mock.calls.some(([sql]) => /FROM directory_integrations/.test(sql))).toBe(false)
  })

  const cases: Array<[string, Row[], boolean, boolean]> = [
    ['one active connection of a bound source', [connection], true, true],
    ['one connection whose source is not bound', [connection], false, false],
    ['no connection', [], true, false],
    ['two connections', [connection, { ...connection, id: 'c2' }], true, false],
    ['a connection that is not active', [{ ...connection, status: 'inactive' }], true, false],
  ]
  for (const [name, connections, bound, resolves] of cases) {
    it(`${name}: ${resolves ? 'resolves' : 'blocks'}`, async () => {
      satisfy()
      process.env.DINGTALK_APP_KEY = 'app'
      const report = await readStrictModeReadiness(reads({ connections, bound }))
      expect(report.loginSource).toEqual({ appConfigured: true, resolvesToOneBoundSource: resolves, met: resolves })
      expect(report.ready).toBe(resolves)
      expect(JSON.stringify(report)).not.toMatch(/corp-a|org-a|c1|"app"/)
    })
  }

  it('counts platform administrators without an organization without blocking on them', async () => {
    satisfy()
    const report = await readStrictModeReadiness(reads({ admins: '2' }))
    expect(report.platformAdministratorsWithoutOrganization).toBe(2)
    expect(report.ready).toBe(true)
  })
})
