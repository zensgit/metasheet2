import { randomBytes, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueryFn } from '../../src/multitable/permission-service'
import { DEFAULT_ENCRYPTION_KEY, DEFAULT_ENCRYPTION_SALT } from '../../src/security/encrypted-secrets'
import { SecretManager } from '../../src/services/ConfigService'
import { editQianProfile, qianProfileInput, readQianVault, writeQianVault } from '../../src/services/qian-model-vault'

const defaults = {
  defaultModel: 'none', quickModel: null, chatModel: null, fallbackModel: null,
  dailyTokens: null, weeklyTokens: null,
}
const input = {
  label: '示例模型', baseUrl: 'https://model.example.invalid/v1', model: 'acme/assistant-mini:1',
  quick: true, chat: true, timeoutSeconds: 45,
}
const profile = editQianProfile({ ...input, apiKey: randomBytes(24).toString('hex') })!
const grants = { history: true, cloudAuthorized: true, results: true, details: true }
const denied = { history: false, cloudAuthorized: false, results: false, details: false }
const patch = { profiles: [profile], settings: { ...defaults, chatModel: profile.id } }
const scope = 'user:fixture-a'
const failure = /^Assistant model vault unavailable$/

function database() {
  const rows = new Map<string, string>()
  const query: QueryFn = async (sql, params = []) => {
    const [k, value, previous] = params as string[]
    expect(k).toMatch(/^qian_model_vault:v1:[a-f0-9]{64}$/)
    if (sql.startsWith('SELECT')) {
      expect(sql).toContain('FROM system_configs WHERE key = $1')
      return { rows: rows.has(k) ? [{ is_encrypted: true, value: rows.get(k) }] : [] }
    }
    if (sql.startsWith('INSERT')) {
      expect(sql).toContain('VALUES ($1, $2, TRUE)')
      expect(sql).toContain('ON CONFLICT (key) DO NOTHING RETURNING key')
      if (rows.has(k)) return { rows: [] }
    } else {
      expect(sql).toContain('UPDATE system_configs SET value = $2')
      expect(sql).toContain('WHERE key = $1 AND value = $3 AND is_encrypted IS TRUE RETURNING key')
      if (!rows.has(k) || rows.get(k) !== previous) return { rows: [] }
    }
    rows.set(k, value)
    return { rows: [{ key: k }] }
  }
  return { query: vi.fn(query), rows, raw: () => [...rows.values()][0] }
}

describe('Qian compatible model inputs', () => {
  it('creates opaque identifiers, preserves omitted keys, and requires re-entry for model or endpoint changes', () => {
    expect(editQianProfile(input)).toBeNull()
    expect(profile.id).toMatch(/^byo-[0-9a-f]{32}$/)
    expect(editQianProfile({ ...input, label: '新名称', timeoutSeconds: 120 }, profile))
      .toEqual({ ...profile, label: '新名称', timeoutSeconds: 120 })
    for (const change of [{ model: 'other' }, { baseUrl: 'https://second.example.invalid' }]) {
      expect(editQianProfile({ ...input, ...change }, profile)).toBeNull()
      const newKey = randomUUID()
      expect(editQianProfile({ ...input, ...change, apiKey: newKey }, profile))
        .toEqual({ ...profile, ...change, apiKey: newKey })
    }
    expect(editQianProfile({ ...input, label: profile.apiKey.slice(0, 10), apiKey: '' }, profile)).toBeNull()
    expect(editQianProfile({ ...input, baseUrl: input.baseUrl + '/' + profile.apiKey }, profile)).toBeNull()
    expect(editQianProfile({ ...input, model: profile.apiKey, apiKey: randomUUID() }, profile)).toBeNull()
  })

  it('accepts the boundary values and partial capabilities', () => {
    const baseUrl = 'https://model.example.invalid/'
    for (const entry of [
      { label: '测'.repeat(40), quick: false, timeoutSeconds: 5, apiKey: 'x' },
      { baseUrl: baseUrl.padEnd(512, 'p'), model: 'M'.repeat(96), chat: false, apiKey: 'x'.repeat(2048) },
      { baseUrl: baseUrl + 'proxy/compatible-mode/v1/', model: 'vendor/Model-4.1_frontier:fast', cloudAuthorized: true },
    ]) expect(qianProfileInput.safeParse({ ...input, ...entry }).success).toBe(true)
  })

  it('requires explicit grants on every edit even if the key stays unchanged', () => {
    expect(profile).toMatchObject(denied)
    const authorized = editQianProfile({ ...input, ...grants }, profile)!
    expect(authorized).toEqual({ ...profile, ...grants })
    expect(editQianProfile(input, authorized)).toEqual(profile)
    const changed = editQianProfile({ ...input, model: 'Changed', apiKey: randomUUID() }, authorized)
    expect(changed).toMatchObject(denied)
    expect(editQianProfile({ ...input, chat: false, cloudAuthorized: true }, authorized))
      .toMatchObject({ ...denied, chat: false, cloudAuthorized: true })
  })

  it.each([
    { id: 'forged' }, { other: 'unknown' }, { label: '' }, { label: '测'.repeat(41) },
    { label: 'name\u202e' }, { label: 'other\nline' }, { label: 'Bearer token' }, { label: 'name: sk-123456' },
    { label: '密码=private' }, { model: '..' }, { model: 'a'.repeat(97) }, { model: 'a b' },
    { model: 'sk-123' }, { label: 'exposed-abc123456', apiKey: 'abc123456' },
    { model: 'abc123456', apiKey: 'abc123456' }, { baseUrl: input.baseUrl + '/' + profile.apiKey, apiKey: profile.apiKey },
    { baseUrl: 'ftp://bad.example.invalid' }, { baseUrl: '//bad' }, { baseUrl: 'https:////host' },
    { baseUrl: 'https://user:pass@model.example.invalid' }, { baseUrl: 'https://user@model.example.invalid' },
    { baseUrl: 'https://model.example.invalid/?' }, { baseUrl: 'https://model.example.invalid#' },
    { baseUrl: 'https://model.example.invalid?auth=hidden' }, { baseUrl: 'https://model.example.invalid/a%23b' },
    { baseUrl: 'https://model.example.invalid\\hidden' }, { baseUrl: input.baseUrl + '\r' },
    { apiKey: '' }, { apiKey: 'a'.repeat(2049) }, { apiKey: 'a\nb' }, { apiKey: 'a b' },
    { apiKey: null }, { apiKey: '示例' }, { apiKey: 'a\x7f' }, { timeoutSeconds: 4 }, { timeoutSeconds: 121 },
    { timeoutSeconds: 5.5 }, { timeoutSeconds: '10' }, { quick: false, chat: false }, { chat: 1 },
    { chat: false, history: true }, { chat: false, results: true }, { details: true, results: false },
    { details: true }, { cloudAuthorized: 'true' }, { results: 'true' }, { history: null }, { details: 0 },
  ])('rejects malformed input or unsafe metadata %#', item => {
    expect(qianProfileInput.safeParse({ ...input, ...item }).success).toBe(false)
  })
})

describe('encrypted Qian model vault', () => {
  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'))
    vi.stubEnv('ENCRYPTION_SALT', randomBytes(24).toString('hex'))
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('leaves an unconfigured scope independent of key material and refuses weak material for credential records', async () => {
    const db = database()
    const initial = await writeQianVault(db.query, scope, 'initial', patch, 'owner')
    const strong = process.env.ENCRYPTION_KEY!
    const salt = process.env.ENCRYPTION_SALT!
    for (const [k, s] of [['', ''], ['weak', salt], [strong, ''], [strong, DEFAULT_ENCRYPTION_SALT], [DEFAULT_ENCRYPTION_KEY, salt]]) {
      vi.stubEnv('ENCRYPTION_KEY', k)
      vi.stubEnv('ENCRYPTION_SALT', s)
      const empty = await readQianVault(db.query, 'user:other', defaults)
      expect(empty).toEqual({ revision: 'initial', updatedAt: null, settings: defaults, profiles: [] })
      expect(empty.settings).not.toBe(defaults)
      await expect(readQianVault(db.query, scope, defaults)).rejects.toThrow(failure)
      await expect(writeQianVault(db.query, 'user:other', 'initial', patch, 'owner')).rejects.toThrow(failure)
      await expect(writeQianVault(db.query, scope, initial!.revision, patch, 'owner')).rejects.toThrow(failure)
    }
    expect(db.rows.size).toBe(1)
  })

  it('seals settings, scope and credentials using the existing key rotation format', async () => {
    const db = database()
    const saved = await writeQianVault(db.query, scope, 'initial', patch, 'actor-fixture')
    expect(saved).toMatchObject(patch)
    expect(saved).not.toHaveProperty('actorId')
    expect(saved).not.toHaveProperty('scope')
    expect(await readQianVault(db.query, scope, defaults)).toEqual(saved)
    const sql = JSON.stringify(db.query.mock.calls)
    for (const text of [profile.label, profile.baseUrl, profile.apiKey, profile.model, scope, 'actor-fixture']) {
      expect(sql.includes(text)).toBe(false)
    }
    const manager = new SecretManager()
    const decrypted = await manager.decrypt(db.raw())
    expect(JSON.parse(decrypted)).toMatchObject({ scope, actorId: 'actor-fixture', ...saved })
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'))
    const rotated = await manager.encrypt(decrypted)
    db.rows.set([...db.rows.keys()][0], rotated)
    expect(await readQianVault(db.query, scope, defaults)).toEqual(saved)
  })

  it('reads legacy encrypted profiles without granting public access and protects newly granted scopes at rest', async () => {
    const db = database()
    const authorized = { ...profile, ...grants }
    const updated = await writeQianVault(db.query, scope, 'initial', { ...patch, profiles: [authorized] }, 'owner')
    expect((await readQianVault(db.query, scope, defaults)).profiles).toEqual([authorized])
    const manager = new SecretManager()
    const legacy = JSON.parse(await manager.decrypt(db.raw()))
    for (const field of Object.keys(grants)) delete legacy.profiles[0][field]
    db.rows.set([...db.rows.keys()][0], await manager.encrypt(JSON.stringify(legacy)))
    const restored = await readQianVault(db.query, scope, defaults)
    expect(restored).toEqual({ ...updated, profiles: [{ ...profile, ...denied }] })
    legacy.profiles[0].details = true
    db.rows.set([...db.rows.keys()][0], await manager.encrypt(JSON.stringify(legacy)))
    await expect(readQianVault(db.query, scope, defaults)).rejects.toThrow(failure)
  })

  it('isolates users, detects swaps, and refuses malformed rows without raw errors', async () => {
    const db = database()
    await writeQianVault(db.query, scope, 'initial', patch, 'actor')
    const raw = db.raw()
    expect((await readQianVault(db.query, 'other', defaults)).profiles).toHaveLength(0)
    const swapped: QueryFn = async () => ({ rows: [{ is_encrypted: true, value: raw }] })
    await expect(readQianVault(swapped, 'other', defaults)).rejects.toThrow(failure)
    const row = { is_encrypted: true, value: raw }
    for (const rows of [[null], [row, row], [{ ...row, is_encrypted: false }], [{ ...row, value: 3 }],
      [{ ...row, value: raw + '?' }], [{ ...row, value: raw.slice(0, -4) }], [{ ...row, value: profile.apiKey }]]) {
      await expect(readQianVault(async () => ({ rows }), scope, defaults)).rejects.toThrow(failure)
    }
    const broken: QueryFn = async () => { throw new Error(profile.apiKey) }
    await expect(readQianVault(broken, scope, defaults)).rejects.toThrow(failure)
    await expect(writeQianVault(broken, scope, 'initial', patch, 'actor')).rejects.toThrow(failure)
  })

  it('protects against stale writes, competing creates, concurrent updates and removed rows', async () => {
    const db = database()
    const compete = (revision: string) => Promise.all(['one', 'two'].map(actor => writeQianVault(db.query, scope, revision, patch, actor)))
    const created = await compete('initial')
    expect(created.filter(Boolean)).toHaveLength(1)
    const rev = created.find(Boolean)!.revision
    const updated = await compete(rev)
    expect(updated.filter(Boolean)).toHaveLength(1)
    const next = updated.find(Boolean)!.revision
    expect(next).not.toBe(rev)
    expect(await writeQianVault(db.query, scope, rev, patch, 'editor')).toBeNull()
    const cleared = await writeQianVault(db.query, scope, next, { profiles: [], settings: defaults }, 'editor')
    expect((await readQianVault(db.query, scope, defaults)).profiles).toEqual([])
    db.rows.clear()
    expect(await writeQianVault(db.query, scope, cleared!.revision, patch, 'editor')).toBeNull()
    expect(db.rows.size).toBe(0)
  })

  it('enforces record integrity, unique ids and 12 profiles per scope', async () => {
    const db = database()
    const profiles = Array.from({ length: 13 }, () => editQianProfile({ ...input, apiKey: randomUUID() })!)
    for (const list of [
      profiles, [profile, profile], [{ ...profile, id: 'built-in' }], [{ ...profile, quick: false, chat: false }],
      [{ ...profile, details: true }], [{ ...profile, chat: false, history: true }], [{ ...profile, chat: false, results: true }],
      [profile, { ...profiles[1], model: profile.apiKey }], [{ ...profile, apiKey: '' }],
    ]) {
      await expect(writeQianVault(db.query, scope, 'initial', { profiles: list, settings: defaults }, 'editor'))
        .rejects.toThrow(failure)
    }
    await expect(writeQianVault(db.query, '', 'initial', patch, 'editor')).rejects.toThrow(failure)
    expect(db.query).not.toHaveBeenCalled()
    expect((await writeQianVault(db.query, scope, 'initial', { ...patch, profiles: profiles.slice(0, 12) }, 'editor'))?.profiles)
      .toHaveLength(12)
  })
})
