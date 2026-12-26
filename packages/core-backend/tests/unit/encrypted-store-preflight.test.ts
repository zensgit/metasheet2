import { createCipheriv, randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { deriveEncryptionKeyFromMaterial, DEFAULT_ENCRYPTION_KEY, DEFAULT_ENCRYPTION_SALT } from '../../src/security/encrypted-secrets'
import { ENCRYPTED_STORE_CATALOG, ENCRYPTED_STORE_COLUMNS_SQL } from '../../src/security/encrypted-store-probe'
import { parseEnv } from '../../src/security/encrypted-store-preflight'
import { main, runDatabase } from '../../src/security/encrypted-store-preflight-cli'

const generate = () => randomBytes(24).toString('hex')
const parts = [generate(), generate(), generate(), generate()]
const env = {
  ENCRYPTION_KEY: generate(), ENCRYPTION_SALT: generate(), NODE_ENV: 'production',
  DATABASE_URL: `postgresql://${parts[0]}:${parts[1]}@${parts[2]}/${parts[3]}`,
}
const plaintext = generate()
const rawError = generate()
const args = ['--env-file', resolve(generate())]
const [first, second] = ENCRYPTED_STORE_CATALOG

async function seal() {
  const key = await deriveEncryptionKeyFromMaterial({ masterKey: env.ENCRYPTION_KEY, salt: env.ENCRYPTION_SALT })
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return 'enc:' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}

function safe(output: unknown, ...extra: string[]) {
  for (const value of [...parts, plaintext, rawError, env.ENCRYPTION_KEY, env.ENCRYPTION_SALT, ...extra]) {
    expect(JSON.stringify(output)).not.toContain(value)
  }
}

function fake(value?: string, fault = '') {
  let readonly = false
  let onError: (error: Error) => void = () => { throw new Error(rawError) }
  const statements: string[] = []
  const client = {
    on(_name: 'error', listener: () => void) { onError = listener },
    async connect() {
      if (fault === 'connect') throw new Error(rawError)
      if (fault === 'event') onError(new Error(rawError))
    },
    async query(sql: string, params?: unknown[]) {
      statements.push(sql)
      if (sql === 'SET default_transaction_read_only = on') {
        if (fault === 'set') throw new Error(rawError)
        readonly = fault !== 'off'
        return { rows: [] }
      }
      if (sql === 'SHOW transaction_read_only') return { rows: [{ transaction_read_only: readonly ? 'on' : 'off' }] }
      if (!readonly) throw new Error(rawError)
      if (sql === ENCRYPTED_STORE_COLUMNS_SQL) {
        return { rows: params?.[0] === first.store && fault !== 'missing' ? first.columns.map(attname => ({ attname })) : [] }
      }
      if (sql === first.sql && fault === 'read') throw new Error(rawError)
      return { rows: sql === second.sql && value ? [{ value }] : [] }
    },
    end: vi.fn(async () => { if (fault === 'end') throw new Error(rawError) }),
  }
  return { client, statements }
}

describe('encrypted store preflight', () => {
  it.each(['same', 'ENCRYPTION_KEY', 'ENCRYPTION_SALT'])('checks %s without disclosing inputs', async setting => {
    const ciphertext = await seal()
    const other = generate()
    const { client, statements } = fake(ciphertext)
    const before = { ...process.env }
    const result = await runDatabase(setting === 'same' ? env : { ...env, [setting]: other }, () => client)
    expect(result.code).toBe(setting === 'same' ? 0 : 3)
    expect(statements.slice(0, 2)).toEqual(['SET default_transaction_read_only = on', 'SHOW transaction_read_only'])
    for (const sql of statements.slice(2)) expect(sql).toMatch(/^\s*SELECT\b/i)
    expect(client.end).toHaveBeenCalledOnce()
    expect(process.env).toEqual(before)
    safe(result, ciphertext, other)
  })

  it.each(['connect', 'set', 'off', 'event', 'end', 'missing', 'read'])('closes after %s and gives incomplete priority', async fault => {
    const ciphertext = await seal()
    const { client, statements } = fake(ciphertext, fault)
    const result = await runDatabase({ ...env, ENCRYPTION_SALT: generate() }, () => client)
    expect(result.code).toBe(2)
    expect(client.end).toHaveBeenCalledOnce()
    if (fault === 'off') expect(statements).toHaveLength(2)
    if (fault === 'read') {
      expect(statements).toContain(second.sql)
      expect(result.lines.join('\n')).toContain('read_failed')
      expect(result.lines.join('\n')).toContain('Total encrypted=1 cannot-open=1')
    }
    safe(result, ciphertext)
  })

  it('uses file TLS, port and search path without merging shell defaults', async () => {
    const { client } = fake()
    const text = Object.entries(env).map(([name, value]) => `${name}=${value}`).join('\n')
    const result = await main(args, { PGPORT: '6543', PGPASSWORD: rawError },
      async () => `${text}\nPGPORT=5433\nPGOPTIONS=-c search_path=public`,
      file => runDatabase(file, config => {
        expect(new URL(config.connectionString!).port).toBe('5433')
        expect(config.options).toBe('-c search_path=public')
        expect(config.ssl).toMatchObject({ rejectUnauthorized: true })
        expect(config.password).toBeUndefined()
        expect(config.connectionTimeoutMillis).toBeGreaterThan(0)
        expect(config.statement_timeout).toBeGreaterThan(0)
        return client
      }))
    expect(result.code).toBe(0)
    expect(result.lines.join('\n')).toContain('PGPASSWORD')
    safe(result)
  })

  it('does not verify a key against plaintext', async () => {
    const result = await runDatabase(env, () => fake(plaintext).client)
    expect(result.code).toBe(0)
    expect(result.lines.join('\n')).toContain('nothing to test')
    safe(result)
  })

  it('keeps only file settings, reports conflicts and inherited differences by name', async () => {
    const other = generate()
    const text = `\uFEFF ENCRYPTION_KEY = "${env.ENCRYPTION_KEY}"\r\n# comment\nENCRYPTION_KEY=${env.ENCRYPTION_KEY}`
    const parsed = parseEnv(text, { ENCRYPTION_KEY: other, unrelated: plaintext })
    expect(parsed.errors).toEqual([])
    expect(parsed.env).toEqual({ ENCRYPTION_KEY: env.ENCRYPTION_KEY })
    expect(parsed.warnings[0]).toContain('ENCRYPTION_KEY')
    const result = await main(args, {}, async () => `${text}\nENCRYPTION_KEY=${other}`)
    expect(result).toEqual({ code: 2, lines: ['Conflict ENCRYPTION_KEY lines 1, 3, 4'] })
    safe([result, parsed.warnings], other)
  })

  it.each(['export DATABASE_URL=x', `DB_SSL='`, 'PGOPTIONS=x # comment', 'NODE_ENV=x\rNODE_ENV=y'])('refuses ambiguous syntax: %s', line => {
    expect(parseEnv(line, {}).errors).not.toHaveLength(0)
  })

  it('refuses bad inputs before connecting even outside production', async () => {
    const create = vi.fn(() => fake().client)
    for (const overrides of [{ ENCRYPTION_KEY: '' }, { ENCRYPTION_SALT: ' ' }, { ENCRYPTION_KEY: DEFAULT_ENCRYPTION_KEY },
      { ENCRYPTION_SALT: DEFAULT_ENCRYPTION_SALT }, { SECRET_PROVIDER: 'file' }, { DATABASE_URL: '' },
      { DATABASE_URL: rawError }, { DATABASE_URL: `postgres://${parts[2]}` }]) {
      const result = await runDatabase({ ...env, NODE_ENV: 'development', ...overrides }, create)
      expect(result.code).toBe(2)
      safe(result)
    }
    expect(create).not.toHaveBeenCalled()
  })

  it('does not echo arguments or filesystem errors', async () => {
    for (const input of [[], ['--env-file'], ['--env-file', rawError], [...args, ...args], ['--help', rawError], args]) {
      const result = await main(input, {}, async () => { throw new Error(rawError) })
      expect(result.code).toBe(2)
      safe(result, args[1])
    }
    expect((await main(['--help'], {})).code).toBe(0)
  })
})
