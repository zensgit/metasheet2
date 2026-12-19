import type { Request } from 'express'
import { describe, expect, it, vi } from 'vitest'
import {
  isQianModelAdmin, qianSettingsSchema,
  type QianSettings,
} from '../../src/services/stock-prep-model-settings'

const defaults: QianSettings = {
  defaultModel: 'none', quickModel: null, chatModel: null, fallbackModel: null,
  dailyTokens: null, weeklyTokens: null,
}

describe('enterprise model assignment schema', () => {
  it('rejects incomplete settings, invalid references, credentials and bad limits', () => {
    for (const invalid of [
      { defaultModel: '' }, { quickModel: 'Other' }, { chatModel: 'a/b' }, { fallbackModel: 'a'.repeat(41) },
      { defaultModel: null }, { dailyTokens: undefined }, { dailyTokens: 1.1 }, { weeklyTokens: 0 },
      { dailyTokens: '5' }, { weeklyTokens: 2_147_483_648 }, { dailyTokens: 80, weeklyTokens: 79 },
      { apiKey: 'unknown' }, { baseUrl: 'unknown' }, { revision: 'initial' },
    ]) {
      const settings = { ...defaults, ...invalid } as QianSettings
      expect(qianSettingsSchema.safeParse(settings).success).toBe(false)
    }
  })

  it('supports independent inheritance and inclusive limits', () => {
    for (const valid of [
      { weeklyTokens: 2_147_483_647 }, { dailyTokens: 1 }, { dailyTokens: 40, weeklyTokens: 40 },
      { chatModel: 'a'.repeat(40) }, { fallbackModel: 'a' },
    ]) expect(qianSettingsSchema.safeParse({ ...defaults, ...valid }).success).toBe(true)
  })

})

describe('model administration', () => {
  function session(overrides: Partial<Request> = {}): Request {
    return {
      method: 'GET', authenticatedTenantId: 'org', user: { id: 'viewer', role: 'admin' }, headers: { authorization: 'Bearer test-session' }, ...overrides,
    } as Request
  }

  it('accepts an admin session only with a fresh database grant', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ allowed: 1 }] }))
    expect(await isQianModelAdmin(session(), query)).toBe(true)
    const [[sql, params]] = query.mock.calls
    expect(params).toEqual(['viewer', 'org'])
    expect(sql).toContain("ur.role_id = 'admin'")
    expect(sql).toContain('u.is_active IS TRUE')
    expect(sql).toContain("u.activation_status = 'activated'")
    expect(sql).toContain("u.role <> 'disabled'")
    expect(sql).not.toContain('FOR SHARE')
    query.mockResolvedValueOnce({ rows: [] })
    expect(await isQianModelAdmin(session(), query)).toBe(false)
  })

  it('locks deployment authority and active org membership during a transactional PUT', async () => {
    const req = session({ method: 'PUT', user: { sub: 'viewer', roles: ['admin'] }, authenticatedTenantId: 'org' })
    const query = vi.fn(async () => ({ rows: [{ allowed: 1 }] }))
    expect(await isQianModelAdmin(req, query)).toBe(true)
    expect(query).toHaveBeenCalledWith(expect.stringMatching(/m\.org_id = \$2 AND m\.is_active IS TRUE[\s\S]*FOR SHARE/), ['viewer', 'org'])
  })

  it('does not accept anonymous, API, embedded, non-admin or cross-org sessions', async () => {
    const query = vi.fn()
    const invalid: Partial<Request>[] = [
      { authenticatedTenantId: undefined }, { user: undefined }, { headers: {} }, { headers: { authorization: 'Bearer mst_test' } },
      { apiTokenId: 'test' }, { embedToken: { part_id: 'test' } }, { user: { id: 'viewer', permissions: ['*:*'] } },
      { user: { id: 'viewer', role: 'disabled', roles: ['admin'] } },
      { user: { role: 'admin' } }, { user: { id: 'viewer', role: 'org_admin' } },
      { user: { id: 'viewer', role: 'admin', tenantId: 'a' }, authenticatedTenantId: 'b' },
    ]
    for (const overrides of invalid) expect(await isQianModelAdmin(session(overrides), query)).toBe(false)
    expect(query).not.toHaveBeenCalled()
  })
})
