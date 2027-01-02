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
    on(_name: 'error', listener: (error: Error) => void) { onError = listener },
    async connect() {
      if (fault === 'event') onError(new Error(rawError))
    },
    async query(sql: string, params?: unknown[]) {
      statements.push(sql)
      if (sql === 'BEGIN READ ONLY') {
        if (readonly || fault === 'begin') throw new Error(rawError)
        readonly = true
        return { rows: [] }
      }
      if (!readonly) throw new Error(rawError)
      if (sql === 'ROLLBACK') {
        readonly = false
        if (fault === 'rollback') throw new Error(rawError)
        return { rows: [] }
      }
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
    for (let index = 0; index < statements.length; index += 3) {
      expect(statements.slice(index, index + 3)).toEqual(['BEGIN READ ONLY', expect.stringMatching(/^\s*SELECT\b/i), 'ROLLBACK'])
    }
    expect(client.end).toHaveBeenCalledOnce()
    expect(process.env).toEqual(before)
    safe(result, ciphertext, other)
  })

  it.each(['begin', 'rollback', 'event', 'end', 'missing', 'read'])('closes after %s and gives incomplete priority', async fault => {
    const ciphertext = await seal()
    const { client, statements } = fake(ciphertext, fault)
    const result = await runDatabase({ ...env, ENCRYPTION_SALT: generate() }, () => client)
    expect(result.code).toBe(2)
    expect(client.end).toHaveBeenCalledOnce()
    if (fault === 'begin') expect(new Set(statements)).toEqual(new Set(['BEGIN READ ONLY']))
    if (fault === 'rollback') expect(statements).toContain('ROLLBACK')
    if (fault === 'read') {
      const index = statements.indexOf(first.sql)
      expect(statements.slice(index, index + 5)).toEqual([first.sql, 'ROLLBACK', 'BEGIN READ ONLY', second.sql, 'ROLLBACK'])
      expect(result.lines.join('\n')).toContain('read_failed')
      expect(result.lines.join('\n')).toContain('Total encrypted=1 cannot-open=1')
    }
    safe(result, ciphertext)
  })

  it.each([
    ['ECONNREFUSED', 'Cannot reach the server.'],
    ['28P01', 'Login refused.'],
    ['28000', 'Login refused.'],
    ['3D000', 'Database does not exist.'],
    ['CERT_HAS_EXPIRED', 'TLS problem.'],
    ['53300', 'Other connection failure (SQLSTATE 53300).'],
    [rawError, 'Other connection failure.'],
  ])('classifies connection failures without raw details (case %#)', async (code, expected) => {
    const { client } = fake()
    client.connect = async () => { throw Object.assign(new Error(rawError), { code }) }
    const result = await runDatabase(env, () => client)
    expect(result.code).toBe(2)
    expect(result.lines[0]).toBe(expected)
    expect(client.end).toHaveBeenCalledOnce()
    safe(result)
  })

  it('defaults an absent NODE_ENV to production including TLS', async () => {
    const text = Object.entries(env).filter(([name]) => name !== 'NODE_ENV').map(([name, value]) => `${name}=${value}`).join('\n')
    const result = await main(args, { NODE_ENV: 'development' }, async () => text,
      file => runDatabase(file, config => {
        expect(config.ssl).toMatchObject({ rejectUnauthorized: true })
        return fake().client
      }))
    expect(result.code).toBe(0)
    expect(result.lines.filter(line => line.includes('assuming production'))).toHaveLength(1)
    safe(result)
  })

  it.each(['', '  ', '"  "', "'\t'"])('treats blank NODE_ENV as absent (case %#)', value => {
    expect(parseEnv(`NODE_ENV=${value}`, {})).toEqual(parseEnv('', {}))
  })

  it.each(['$', '`', '\\'])('requires single quotes for Bash expansion characters outside Windows (case %#)', char => {
    const value = `a${char}b`
    const literal = parseEnv(`APP_NAME='${value}'`, {}, 'linux')
    expect(literal.errors).toEqual([])
    expect(literal.env.APP_NAME).toBe(value)
    for (const input of [value, `"${value}"`]) {
      const text = `UNRELATED=${value}\nAPP_NAME=${input}`
      expect(parseEnv(text, {}, 'linux').errors).toEqual(['Ambiguous APP_NAME line 2'])
      expect(parseEnv(text, {}, 'win32')).toEqual(literal)
    }
  })

  it.each(['\u00a0APP_NAME=x', 'APP_NAME=x\u00a0', 'APP_NAME="中"'])('rejects non-ASCII on the raw setting line (case %#)', async line => {
    const run = vi.fn()
    const result = await main(args, {}, async () => `# 注释\nUNRELATED=中\n${line}`, run)
    expect(result).toEqual({ code: 2, lines: ['Non-ASCII APP_NAME line 3'] })
    expect(run).not.toHaveBeenCalled()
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
    expect(parsed.env).toEqual({ ENCRYPTION_KEY: env.ENCRYPTION_KEY, NODE_ENV: 'production' })
    expect(parsed.warnings.join('\n')).toContain('ENCRYPTION_KEY')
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
