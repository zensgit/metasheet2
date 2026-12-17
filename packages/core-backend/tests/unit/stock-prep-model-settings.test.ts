import type { Request } from 'express'
import { describe, expect, it, vi } from 'vitest'
import type { QueryFn } from '../../src/multitable/permission-service'
import {
  isQianModelAdmin, qianSettingsSchema, readQianSettings, writeQianSettings,
  type QianSettings,
} from '../../src/services/stock-prep-model-settings'

const key = 'stock_prep_model_settings'
const defaults: QianSettings = {
  defaultModel: 'deepseek-495', quickModel: null, chatModel: null, fallbackModel: null,
  dailyTokens: null, weeklyTokens: null,
}
const custom: QianSettings = {
  ...defaults, quickModel: 'other', chatModel: 'other', fallbackModel: 'third', dailyTokens: 100, weeklyTokens: 700,
}

function database() {
  let value: string | null = null
  const handler: QueryFn = async (sql, params = []) => {
    expect(params[0]).toBe(key)
    if (sql.startsWith('SELECT')) {
      expect(sql).toMatch(/FROM system_configs WHERE key = \$1/)
      return { rows: value === null ? [] : [{ value, is_encrypted: false }] }
    }
    if (sql.startsWith('INSERT')) {
      expect(sql).toContain('ON CONFLICT (key) DO NOTHING RETURNING key')
      if (value !== null) return { rows: [] }
    } else {
      expect(sql).toMatch(/UPDATE system_configs .*value = \$2/)
      expect(sql).toContain('WHERE key = $1 AND value = $3 AND is_encrypted IS FALSE RETURNING key')
      if (value === null || params[2] !== value) return { rows: [] }
    }
    expect(typeof params[1]).toBe('string')
    value = String(params[1])
    return { rows: [{ key }] }
  }
  return { query: vi.fn(handler), raw: () => value }
}

describe('deployment model preferences', () => {
  it('defaults to 495 without inserting a row or sharing mutable defaults', async () => {
    const db = database()
    const snapshot = await readQianSettings(db.query)
    expect(snapshot).toEqual({ revision: 'initial', updatedAt: null, settings: defaults })
    snapshot.settings.dailyTokens = 20
    expect((await readQianSettings(db.query)).settings).toEqual(defaults)
    expect(db.raw()).toBeNull()
  })

  it('keeps actor ID in storage only and returns the exact persisted revision on update', async () => {
    const db = database()
    const first = await writeQianSettings(db.query, 'initial', custom, 'editor')
    expect(first?.revision).toMatch(/^[a-f0-9-]{36}$/)
    expect(new Date(first!.updatedAt!).toISOString()).toBe(first?.updatedAt)
    expect(first).toEqual({ revision: first?.revision, updatedAt: first?.updatedAt, settings: custom })
    expect(JSON.parse(db.raw()!)).toEqual({ ...first, actorId: 'editor' })
    expect(await readQianSettings(db.query)).toEqual(first)
    const second = await writeQianSettings(db.query, first!.revision, defaults, 'owner')
    expect(second?.revision).not.toBe(first?.revision)
    expect(JSON.parse(db.raw()!)).toEqual({ ...second, actorId: 'owner' })
    expect(await readQianSettings(db.query)).toEqual(second)
    expect(second?.settings).toEqual(defaults)
    expect(await writeQianSettings(db.query, first!.revision, custom, 'editor')).toBeNull()
    expect(await readQianSettings(db.query)).toEqual(second)
  })

  it('permits only one competing create and one competing update', async () => {
    const db = database()
    const compete = (revision: string) => Promise.all([
      writeQianSettings(db.query, revision, custom, 'alice'),
      writeQianSettings(db.query, revision, defaults, 'bob'),
    ])
    const [first, conflict] = await compete('initial')
    expect(first).not.toBeNull()
    expect(conflict).toBeNull()
    const [second, stale] = await compete(first!.revision)
    expect(second).not.toBeNull()
    expect(stale).toBeNull()
    expect(await readQianSettings(db.query)).toEqual(second)
    expect(db.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE'))).toHaveLength(2)
  })

  it('does not upsert after a concurrent removal', async () => {
    const db = database()
    expect(await writeQianSettings(db.query, 'absent', custom, 'owner')).toBeNull()
    expect(db.raw()).toBeNull()
  })

  it('validates both raw inputs and complete shapes before any writes', async () => {
    const db = database()
    for (const invalid of [
      { defaultModel: '' }, { quickModel: 'Other' }, { chatModel: 'a/b' }, { fallbackModel: 'a'.repeat(41) },
      { defaultModel: null }, { dailyTokens: undefined }, { dailyTokens: 1.1 }, { weeklyTokens: 0 },
      { dailyTokens: '5' }, { weeklyTokens: 2_147_483_648 }, { dailyTokens: 80, weeklyTokens: 79 },
      { apiKey: 'unknown' }, { baseUrl: 'unknown' }, { revision: 'initial' },
    ]) {
      const settings = { ...defaults, ...invalid } as QianSettings
      expect(qianSettingsSchema.safeParse(settings).success).toBe(false)
      await expect(writeQianSettings(db.query, 'initial', settings, 'editor')).rejects.toThrow('Invalid assistant model settings')
    }
    await expect(writeQianSettings(db.query, 'initial', custom, ' ')).rejects.toThrow()
    expect(db.query).not.toHaveBeenCalled()
  })

  it('supports independent inheritance and inclusive limits', () => {
    for (const valid of [
      { weeklyTokens: 2_147_483_647 }, { dailyTokens: 1 }, { dailyTokens: 40, weeklyTokens: 40 },
      { chatModel: 'a'.repeat(40) }, { fallbackModel: 'a' },
    ]) expect(qianSettingsSchema.safeParse({ ...defaults, ...valid }).success).toBe(true)
  })

  it('fails closed for malformed, encrypted or ambiguous rows without echoing content', async () => {
    const db = database()
    const result = await writeQianSettings(db.query, 'initial', custom, 'editor')
    const row = { value: db.raw(), is_encrypted: false }
    for (const rows of [
      [null], [row, row], [{ ...row, is_encrypted: true }], [{ ...row, value: null }],
      [{ ...row, value: 'invalid json' }], [{ ...row, value: JSON.stringify(result) }],
      [{ ...row, value: JSON.stringify({ ...result, actorId: 'editor', other: 'hidden' }) }],
      [{ ...row, value: JSON.stringify({ ...result, actorId: 'editor', revision: 'initial' }) }],
      [{ ...row, value: JSON.stringify({ ...result, actorId: 'editor', settings: { ...defaults, extra: 'test' } }) }],
    ]) {
      const query = vi.fn(async () => ({ rows }))
      await expect(readQianSettings(query)).rejects.toThrow(/^Invalid assistant model settings$/)
      await expect(writeQianSettings(query, result!.revision, defaults, 'owner')).rejects.toThrow(/^Invalid assistant model settings$/)
      expect(query).toHaveBeenCalledTimes(2)
    }
  })
})

describe('model administration', () => {
  function session(overrides: Partial<Request> = {}): Request {
    return {
      method: 'GET', user: { id: 'viewer', role: 'admin' }, headers: { authorization: 'Bearer test-session' }, ...overrides,
    } as Request
  }

  it('accepts an admin session only with a fresh database grant', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ allowed: 1 }] }))
    expect(await isQianModelAdmin(session(), query)).toBe(true)
    const [[sql, params]] = query.mock.calls
    expect(params).toEqual(['viewer'])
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
      { user: undefined }, { headers: {} }, { headers: { authorization: 'Bearer mst_test' } },
      { apiTokenId: 'test' }, { embedToken: { part_id: 'test' } }, { user: { id: 'viewer', permissions: ['*:*'] } },
      { user: { id: 'viewer', role: 'disabled', roles: ['admin'] } },
      { user: { role: 'admin' } }, { user: { id: 'viewer', role: 'org_admin' } },
      { user: { id: 'viewer', role: 'admin', tenantId: 'a' }, authenticatedTenantId: 'b' },
    ]
    for (const overrides of invalid) expect(await isQianModelAdmin(session(overrides), query)).toBe(false)
    expect(query).not.toHaveBeenCalled()
  })
})
