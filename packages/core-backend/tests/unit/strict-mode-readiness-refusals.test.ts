/**
 * MO-S1 readiness and flag manifest: what the attack round on this slice found the report and the manifest let pass
 * (S1-RDY-1..6). Each case is red on the head that round reviewed. Behaviour case by case is in
 * strict-mode-readiness.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluateFlagRules, GLOBAL_HISTORY_FLAG_BY_KEY } from '../../../../scripts/ops/global-history-flag-manifest.mjs'
import { readStrictModeReadiness } from '../../src/org/strict-mode-readiness'

const ENV_KEYS = [
  'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED',
  'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED',
  'EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED',
  'DINGTALK_AUTH_AUTO_LINK_EMAIL',
  'DINGTALK_AUTH_AUTO_PROVISION',
  'DINGTALK_AUTH_REQUIRE_GRANT',
  'ENABLE_PLM',
  'RBAC_BYPASS',
  'ENABLE_METRICS_STREAM',
  'DIRECTORY_DEPROVISION_ENABLED',
  'APPROVAL_S1_ORG_PIN_ENABLED',
  'DINGTALK_CONTAINER_LOGIN_ENABLED',
  'SECURITY_ACTION_PROOF_ENABLED',
  'DINGTALK_CLIENT_ID',
  'DINGTALK_APP_KEY',
  'DINGTALK_CORP_ID',
  'DINGTALK_ALLOWED_CORP_IDS',
] as const

const MEMBER_GROUP_INDEXES = { rows: [{ complete: true, keys: ['name', 'org_id'] }] }

const saved: Record<string, string | undefined> = {}

function satisfySwitches(): void {
  process.env.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED = 'true'
  process.env.DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED = 'true'
  process.env.EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED = 'true'
  process.env.DINGTALK_AUTH_REQUIRE_GRANT = 'true'
  process.env.ENABLE_PLM = 'false'
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe('MO-S1 readiness and flag manifest: what must not pass', () => {
  it('S1-RDY-1: PLATFORM_ADMIN_WITHOUT_ORG_SQL 必须限定活跃组织，不能漏计仅属暂停/关闭组织的管理员', async () => {
    satisfySwitches()
    const query = vi.fn(async (sql: string) => {
      if (/FROM directory_web_login/.test(sql)) return { rows: [] }
      if (/FROM users u/.test(sql)) return { rows: [{ count: '0' }] }
      if (/to_regclass\('platform_member_groups'\)/.test(sql)) return MEMBER_GROUP_INDEXES
      throw new Error(`unexpected statement: ${sql}`)
    })
    await readStrictModeReadiness(query)
    const adminSql = query.mock.calls.find(([sql]) => /FROM users u/.test(sql))?.[0] ?? ''
    expect(adminSql).toMatch(/orgs\s+o/i)
    expect(adminSql).toMatch(/status\s*=\s*'active'/i)
  })

  it('S1-RDY-2: BOUND_SOURCE_SQL 必须校验来源所属组织处于 active 状态', async () => {
    satisfySwitches()
    process.env.DINGTALK_APP_KEY = 'env-app'
    const query = vi.fn(async (sql: string) => {
      if (/FROM directory_web_login/.test(sql)) return { rows: [] }
      if (/FROM directory_integrations/.test(sql)) {
        return { rows: [{ id: 'c1', org_id: 'org-suspended', corp_id: 'corp-a', status: 'active' }] }
      }
      if (/FROM org_directory_sources/.test(sql)) return { rows: [{ found: 1 }] }
      if (/to_regclass\('platform_member_groups'\)/.test(sql)) return MEMBER_GROUP_INDEXES
      if (/to_regclass\('directory_connection_login_scope'\)/.test(sql)) return { rows: [{ present: false }] }
      if (/FROM users u/.test(sql)) return { rows: [{ count: '0' }] }
      throw new Error(`unexpected statement: ${sql}`)
    })
    await readStrictModeReadiness(query)
    const boundSql = query.mock.calls.find(([sql]) => /FROM org_directory_sources/.test(sql))?.[0] ?? ''
    expect(boundSql).toMatch(/orgs/i)
    expect(boundSql).toMatch(/status\s*=\s*'active'/i)
  })

  it('S1-RDY-3: readWebSelection 应检查严格登录作用域表 directory_connection_login_scope', async () => {
    satisfySwitches()
    const query = vi.fn(async (sql: string) => {
      if (/FROM directory_web_login/.test(sql)) {
        return {
          rows: [{
            integration_id: 'c1',
            revision: 'r1',
            redirect_uri: 'https://example.test/login/dingtalk/callback',
            corp_id: 'corp-a',
            app_key: 'web-app',
            status: 'active',
            has_secret: true,
            secret: null,
            matches: true,
          }],
        }
      }
      if (/FROM directory_integrations/.test(sql)) {
        return { rows: [{ id: 'c1', org_id: 'org-a', corp_id: 'corp-a', status: 'active' }] }
      }
      if (/FROM org_directory_sources/.test(sql)) return { rows: [{ found: 1 }] }
      if (/to_regclass\('directory_connection_login_scope'\)/.test(sql)) return { rows: [{ present: true }] }
      if (/FROM directory_connection_login_scope/.test(sql)) return { rows: [{ found: 1 }] }
      if (/FROM users u/.test(sql)) return { rows: [{ count: '0' }] }
      if (/to_regclass\('platform_member_groups'\)/.test(sql)) return MEMBER_GROUP_INDEXES
      throw new Error(`unexpected statement: ${sql}`)
    })
    const report = await readStrictModeReadiness(query)
    expect(query.mock.calls.some(([sql]) => /directory_connection_login_scope/i.test(sql))).toBe(true)
    expect(report.loginSource.webSelection.resolvesToOneBoundSource).toBe(false)
  })

  it('S1-RDY-4: readEnvironmentApplication 必须校验 DINGTALK_ALLOWED_CORP_IDS 企业白名单', async () => {
    satisfySwitches()
    process.env.DINGTALK_APP_KEY = 'env-app'
    process.env.DINGTALK_ALLOWED_CORP_IDS = 'corp-allowed-only'
    const query = vi.fn(async (sql: string) => {
      if (/FROM directory_web_login/.test(sql)) return { rows: [] }
      if (/FROM directory_integrations/.test(sql)) {
        return { rows: [{ id: 'c1', org_id: 'org-a', corp_id: 'corp-disallowed', status: 'active' }] }
      }
      if (/FROM org_directory_sources/.test(sql)) return { rows: [{ found: 1 }] }
      if (/FROM users u/.test(sql)) return { rows: [{ count: '0' }] }
      if (/to_regclass\('platform_member_groups'\)/.test(sql)) return MEMBER_GROUP_INDEXES
      throw new Error(`unexpected statement: ${sql}`)
    })
    const report = await readStrictModeReadiness(query)
    expect(report.loginSource.environment.resolvesToOneBoundSource).toBe(false)
    expect(report.loginSource.met).toBe(false)
  })

  it('S1-RDY-5: DINGTALK_CLIENT_ID 与 DINGTALK_APP_KEY 不一致时不得判定环境应用可解析', async () => {
    satisfySwitches()
    process.env.DINGTALK_CLIENT_ID = 'client-id-a'
    process.env.DINGTALK_APP_KEY = 'app-key-b'
    const query = vi.fn(async (sql: string) => {
      if (/FROM directory_web_login/.test(sql)) return { rows: [] }
      if (/FROM directory_integrations/.test(sql)) {
        return { rows: [{ id: 'c1', org_id: 'org-a', corp_id: 'corp-a', status: 'active' }] }
      }
      if (/FROM org_directory_sources/.test(sql)) return { rows: [{ found: 1 }] }
      if (/FROM users u/.test(sql)) return { rows: [{ count: '0' }] }
      if (/to_regclass\('platform_member_groups'\)/.test(sql)) return MEMBER_GROUP_INDEXES
      throw new Error(`unexpected statement: ${sql}`)
    })
    const report = await readStrictModeReadiness(query)
    expect(report.loginSource.environment.resolvesToOneBoundSource).toBe(false)
    expect(report.loginSource.met).toBe(false)
  })

  it('S1-RDY-6: 开关清单 MULTI_ORG_ENABLED.conflictsWith 应包含 ENABLE_METRICS_STREAM 并报互斥违规', () => {
    expect(GLOBAL_HISTORY_FLAG_BY_KEY.MULTI_ORG_ENABLED.conflictsWith).toContain('ENABLE_METRICS_STREAM')
    const violations = evaluateFlagRules({
      MULTI_ORG_ENABLED: 'true',
      MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED: 'true',
      DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED: 'true',
      EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED: 'true',
      DINGTALK_AUTH_REQUIRE_GRANT: 'true',
      ENABLE_PLM: 'false',
      ENABLE_METRICS_STREAM: 'true',
    })
    expect(violations.some((v) => v.conflicting?.includes('ENABLE_METRICS_STREAM'))).toBe(true)
  })
})
