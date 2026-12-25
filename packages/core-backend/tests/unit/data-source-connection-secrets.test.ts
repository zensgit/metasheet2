import { createRequire } from 'node:module'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'

vi.mock('../../src/audit/audit', () => ({ auditLog: vi.fn(async () => {}) }))

import { auditLog } from '../../src/audit/audit'
import type { DataSourceConfig } from '../../src/data-adapters/BaseAdapter'
import { DataSourceManager } from '../../src/data-adapters/DataSourceManager'
import { PostgresAdapter } from '../../src/data-adapters/PostgresAdapter'
import { dataSourcesRouter, getDataSourceManager } from '../../src/routes/data-sources'

const mysql = createRequire(import.meta.url)('mysql2/promise') as { createPool: (config: Record<string, unknown>) => unknown }

const TOKEN = 'eyJhbGciOi.stored-token.c2lnbg'
const PASSWORD = 'p:ss/w0rd#1'

const PLM_ENV = ['PLM_BASE_URL', 'PLM_URL', 'PLM_TENANT_ID', 'PLM_ORG_ID', 'PLM_API_MODE', 'PLM_API_TOKEN', 'PLM_TOKEN', 'PLM_AUTH_TOKEN'] as const
const savedEnv: Partial<Record<(typeof PLM_ENV)[number], string>> = {}

beforeEach(() => {
  for (const key of PLM_ENV) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  vi.mocked(auditLog).mockClear()
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const key of PLM_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('a connection failure never repeats a stored credential', () => {
  const redact = (message: string, config: Record<string, unknown> = {}) =>
    new PostgresAdapter({ id: 's', name: 's', type: 'postgres', connection: {}, ...config } as DataSourceConfig).redactCause(message)

  it.each([
    ['JSON', `rejected {"Authorization":"Bearer ${TOKEN}","x-tenant-id":"tenant-a"}`, 'x-tenant-id'],
    ['JSON with spaces', `rejected {"authorization": "Bearer ${TOKEN}", "x-tenant-id": "tenant-a"}`, 'x-tenant-id'],
    ['JSON inside JSON', `rejected "{\\"Authorization\\":\\"Bearer ${TOKEN}\\",\\"x-tenant-id\\":\\"tenant-a\\"}"`, 'x-tenant-id'],
    ['a printed object', `rejected { Authorization: 'Bearer ${TOKEN}', 'x-tenant-id': 'tenant-a' }`, 'x-tenant-id'],
    ['text cut off in the middle', `rejected {"Authorization":"Bearer ${TOKEN}`, 'rejected'],
    ['an escaped quote in the value', `rejected {"Authorization":"Digest a=\\"b\\", response=\\"${TOKEN}\\"","x-tenant-id":"tenant-a"}`, 'x-tenant-id'],
    ['a quoted key', `rejected {"password":"${TOKEN}","host":"db"}`, 'host'],
    ['a longer key', `rejected access_token=${TOKEN} client_secret: ${TOKEN} password2=${TOKEN} host=db`, 'host=db'],
    ['a URL', `cannot parse http://reader:${TOKEN}@db:80/x`, 'db:80/x'],
    ['a query', `GET /x?authorityCode=${TOKEN} appKey: ${TOKEN} accessKey=${TOKEN} private_key=${TOKEN} passwd=a&${TOKEN}`, 'GET /x?'],
  ])('that nobody configured, written as %s', (_form, message, kept) => {
    const shown = redact(message)
    expect(shown).not.toContain(TOKEN)
    expect(shown).toContain('***')
    expect(shown).toContain(kept)
  })

  it.each([
    ['a header', { connection: { headers: { Authorization: `Bearer ${TOKEN}` } } }],
    ['a header with a name of its own', { connection: { headers: { 'X-Site-Pass': TOKEN } } }],
    ['headers kept as text', { connection: { headers: JSON.stringify({ 'X-Site-Pass': TOKEN }) } }],
    ['a token beside the address', { connection: { accessToken: TOKEN } }],
    ['a private key', { connection: { privateKey: TOKEN } }],
    ['a list of keys', { connection: { ssl: { key: [TOKEN] } } }],
    ['a list of keys with their settings', { connection: { ssl: { pfx: [{ buf: TOKEN }] } } }],
    ['settings under such a name', { connection: { auth: { in: 'query', value: TOKEN } } }],
    ['settings kept as text under such a name', { connection: { credentials: JSON.stringify([{ value: TOKEN }]) } }],
    ['a setting inside a setting', { connection: { ssl: { key: TOKEN } } }],
    ['settings kept as text', { connection: { ssl: JSON.stringify({ pfx: TOKEN }) } }],
    ['the bearer token', { credentials: { bearerToken: TOKEN } }],
    ['an option', { options: { password2: TOKEN } }],
    ['the password in an address', { connection: { uri: `mongodb://reader:${TOKEN}@db/erp?x=1` } }],
    ['the token in an address', { connection: { url: `http://${TOKEN}@db` } }],
    ['an address inside a JSON text', { connection: { proxy: JSON.stringify({ url: `http://reader:${TOKEN}@db` }) } }],
    ['a header of one endpoint', { options: { endpoints: [{ url: '/items', headers: { Authorization: `Bearer ${TOKEN}` } }] } }],
  ])('that is stored as %s', (_where, config) => {
    expect(redact(`the server said no to ${TOKEN}`, config)).toBe('the server said no to ***')
  })

  it('that is stored as a number', () => {
    expect(redact('Received type number (12345678)', { connection: { password: 12345678 } })).toBe('Received type number (***)')
  })

  it.each(['two words', 'Pass/123', 'a?b#c', 'at@home'])('that is stored in an address, unescaped: %s', (password) => {
    const url = `http://reader:${password}@db:80/x`
    for (const connection of [{ url }, { headers: { Referer: url } }]) {
      expect(redact(`cannot parse ${url}`, { connection })).toBe('cannot parse http://***@db:80/x')
    }
  })

  it('that has more than one line, in a message with JSON', () => {
    const key = `first line\n${TOKEN}`
    expect(redact(`rejected ${JSON.stringify({ x: key })}`, { connection: { ssl: { key } } })).toBe('rejected {"x":"***"}')
  })

  it('and does not grow with a credential that looks like the mask', () => {
    const apiKey = JSON.stringify(Array(6).fill('*'))
    expect(redact('SELECT * FROM t', { credentials: { apiKey } })).toBe('SELECT * FROM t')
    expect(redact('empty password', { connection: { url: 'http://reader:@db' } })).toBe('empty password')
  })

  it('and copes with a text that is nested without end', () => {
    const nested = '['.repeat(20_000) + ']'.repeat(20_000)
    expect(redact('it failed', { connection: { password: nested, note: nested } })).toBe('it failed')
  })

  it('that is stored in a text of its own form', () => {
    const headers = `X-Site-Pass ${TOKEN}`
    expect(redact(`cannot read '${headers}'`, { connection: { headers } })).toBe("cannot read '***'")
  })

  it('that is stored in a JSON text which the message repeats', () => {
    const ssl = JSON.stringify({ key: `first line\n${TOKEN}` })
    expect(redact(`Unknown SSL profile '${ssl}'`, { connection: { ssl } })).toBe("Unknown SSL profile '***'")
  })

  it('and leaves the rest of the message alone', () => {
    const message = 'connect ECONNREFUSED 10.0.0.1:1433 for erp.example.test (tenant-a, attempt 1 of 3)'
    expect(redact(message, {
      connection: { host: '10.0.0.1', headers: { Host: 'erp.example.test', 'x-tenant-id': 'tenant-a', 'X-Attempt': '1' } },
      credentials: { username: 'reader', password: PASSWORD },
    })).toBe(message)
  })

  it('and does not take long over a long message', () => {
    const parts = ['a', 'a-', 'a.', 'a://', 'token="', 'authorization ']
    const spaces = ' '.repeat(100_000)
    for (const message of [...parts.map((part) => part.repeat(100_000 / part.length)), `authorization:${spaces})`, `token=${spaces})`]) {
      const started = performance.now()
      redact(message)
      expect(performance.now() - started, message.slice(0, 16)).toBeLessThan(1_000)
    }
  })

  it('neither in the log nor in the refusal, when a PLM source has its headers as text', async () => {
    const manager = new DataSourceManager()
    await manager.addDataSource({
      id: 'plm-text', name: 'plm-text', type: 'plm',
      connection: { url: 'http://127.0.0.1:9', headers: JSON.stringify({ Authorization: `Bearer ${TOKEN}` }) },
      options: { tenantId: 'tenant-a', autoConnect: false },
    }, { ownerId: 'alice' })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    const refusal = await manager.connectDataSource('plm-text').then(() => null, (error: unknown) => error as Error)

    expect(refusal).toMatchObject({ status: 503 })
    expect(refusal?.message).not.toContain(TOKEN)
    expect(logged).toHaveBeenCalled()
    expect(JSON.stringify(logged.mock.calls)).not.toContain(TOKEN)
  })
})

describe('the routes never give back, or audit, a credential that sits in the connection', () => {
  const pinned = usePinnedServer()
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.user = { id: 'alice', role: 'admin' } as never; next() })
  app.use(dataSourcesRouter())
  const connection = {
    url: 'http://127.0.0.1:9',
    headers: { 'x-tenant-id': 'tenant-a', authorization: `Bearer ${TOKEN}` },
    password: PASSWORD,
  }
  const stored = (id: string) => getDataSourceManager().getDataSource(id).getConfig().connection
  const add = (id: string, over: Record<string, unknown> = {}) => getDataSourceManager().addDataSource({
    id, name: id, type: 'plm', connection: { ...connection, ...over }, options: { autoConnect: false, token: TOKEN, endpoints: [{ url: '/items', headers: { Authorization: TOKEN } }] },
  } as unknown as DataSourceConfig, { ownerId: 'alice', persist: false })

  it('on read, update, credential change and delete', async () => {
    pinned.setApp(app)
    await add('conn-secret')
    const url = '/api/data-sources/conn-secret'
    const adapter = getDataSourceManager().getDataSource('conn-secret') as unknown as {
      connect(): Promise<void>
      onError(error: Error): Promise<void>
    }
    vi.spyOn(adapter, 'connect').mockImplementation(async () => {
      const error = new Error(`the server said no to ${TOKEN}`)
      await adapter.onError(error)
      throw error
    })
    const tested = await request(pinned.url()).get(`${url}/test`)
    expect(tested.body.data.error.message).toBe('the server said no to ***')

    const answers = [
      await request(pinned.url()).get(url),
      await request(pinned.url()).put(url).send({ name: 'renamed' }),
      await request(pinned.url()).put(`${url}/credentials`).send({ credentials: { username: 'reader' } }),
      await request(pinned.url()).get(url),
    ]
    for (const answer of answers) {
      expect(answer.status).toBe(200)
      expect(answer.body.data.connection).toEqual({
        url: 'http://127.0.0.1:9', headers: { 'x-tenant-id': 'tenant-a', authorization: '***' },
      })
      expect(answer.body.data.options).toEqual({ autoConnect: false, endpoints: [{ url: '/items', headers: { Authorization: '***' } }] })
    }
    expect(stored('conn-secret')).toEqual(connection)
    const deleted = await request(pinned.url()).delete(url)
    expect(deleted.body).toEqual({ ok: true, data: { id: 'conn-secret', removed: true } })

    const audited = vi.mocked(auditLog).mock.calls.map(([entry]) => entry)
    expect(audited.map((entry) => entry.action)).toEqual(['update', 'update_credentials', 'delete'])
    expect(JSON.stringify(audited)).not.toContain(TOKEN)
    expect(JSON.stringify(audited)).not.toContain(PASSWORD)
  })

  it.each([
    ['auth', `Bearer ${TOKEN}`], ['privateKey', TOKEN], ['clientSecret', TOKEN], ['refresh_token', TOKEN], ['pwd', TOKEN],
    ['apiKey2', TOKEN], ['accessKeyId', TOKEN], ['appKey', TOKEN], ['authorityCode', TOKEN], ['privateKeyData', TOKEN], ['keyPem', TOKEN],
    ['ssl', JSON.stringify({ pfx: TOKEN })], ['tls', JSON.stringify({ key: [TOKEN] })],
  ])('whatever it is called: %s', async (name, value) => {
    pinned.setApp(app)
    await add(`conn-${name}`, { [name]: value, encrypt: true, note: '{ not settings' })
    const shown = (await request(pinned.url()).get(`/api/data-sources/conn-${name}`)).body.data.connection
    expect(shown).toEqual({
      url: 'http://127.0.0.1:9', headers: { 'x-tenant-id': 'tenant-a', authorization: '***' }, encrypt: true, note: '{ not settings',
    })
  })

  it('and a form that sends back what it was shown changes nothing', async () => {
    pinned.setApp(app)
    const headers = JSON.stringify(connection.headers)
    await add('conn-echo', { headers })
    const url = '/api/data-sources/conn-echo'
    const shown = (await request(pinned.url()).get(url)).body.data
    expect(shown.connection).toEqual({ url: 'http://127.0.0.1:9' })

    const saved = await request(pinned.url()).put(url).send({ name: 'renamed', connection: shown.connection })
    expect(saved.status).toBe(200)
    expect(stored('conn-echo')).toEqual({ ...connection, headers })
  })

  it('nor the user and password in an address: they stay, but they do not go along to another address', async () => {
    pinned.setApp(app)
    const address = `http://reader:a@two words/${TOKEN}@127.0.0.1:9/x?y=1`
    await add('conn-address', { url: address, mirrors: [address], headers: { Referer: address }, path: `/x?y=1&token=${TOKEN}` })
    const url = '/api/data-sources/conn-address'
    const shown = 'http://***@127.0.0.1:9/x?y=1'
    expect((await request(pinned.url()).get(url)).body.data.connection)
      .toEqual({ url: shown, mirrors: [shown], headers: { Referer: shown }, path: '/x?y=1&token=***' })
    const send = (sent: string, name = 'url') => request(pinned.url()).put(url).send({ connection: { [name]: sent } })

    expect((await send(shown)).status).toBe(200)
    expect(stored('conn-address').url).toBe(address)
    const refused = await send('http://***@127.0.0.1:10')
    expect(refused.status).toBe(400)
    expect(refused.body.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'connection.url: *** stands for a stored credential. Enter the credential itself to change this setting.',
    })
    expect((await send(shown, '')).status).toBe(400)
    expect(stored('conn-address').url).toBe(address)
    expect((await send('http://127.0.0.1:9/x?y=1')).status).toBe(200)
    expect(stored('conn-address').url).toBe('http://127.0.0.1:9/x?y=1')
    expect(JSON.stringify(vi.mocked(auditLog).mock.calls)).not.toContain(TOKEN)
  })

  it('nor the ones in an option', async () => {
    pinned.setApp(app)
    await add('conn-option')
    const manager = getDataSourceManager()
    const itemType = `http://reader:${TOKEN}@127.0.0.1:9`
    manager.getDataSource('conn-option').getConfig().options!.itemType = itemType
    const url = '/api/data-sources/conn-option'
    const { options } = (await request(pinned.url()).get(url)).body.data
    expect(options.itemType).toBe('http://***@127.0.0.1:9')

    expect((await request(pinned.url()).put(url).send({ options: { ...options, tenantId: 'tenant-b' } })).status).toBe(200)
    expect(manager.getDataSource('conn-option').getConfig().options).toMatchObject({ itemType, tenantId: 'tenant-b', token: TOKEN })
    const refused = await request(pinned.url()).put(url).send({ options: { itemType: 'http://***@127.0.0.1:10' } })
    expect(refused.status).toBe(400)
    expect(refused.body.error.message).toMatch(/^options\.itemType: \*\*\* stands for a stored credential\./)
  })

  it('and a text that is nested without end is a text like any other', async () => {
    pinned.setApp(app)
    const note = '['.repeat(20_000) + ']'.repeat(20_000)
    await add('conn-deep', { note })
    const url = '/api/data-sources/conn-deep'
    expect((await request(pinned.url()).get(url)).body.data.connection.note).toBe(note)
    expect((await request(pinned.url()).put(url).send({ name: 'renamed' })).status).toBe(200)
  })
})

describe('MySQL', () => {
  it('gets its own options only, so the driver has nothing to complain about', async () => {
    const createPool = mysql.createPool
    const complaints = vi.spyOn(console, 'error').mockImplementation(() => {})
    const seen: Array<Record<string, unknown>> = []
    vi.spyOn(mysql, 'createPool').mockImplementation((config) => {
      seen.push(config)
      void (createPool(config) as { end: () => Promise<void> }).end()
      return { getConnection: async () => ({ ping: async () => undefined, release: () => undefined }), end: async () => undefined }
    })
    const manager = new DataSourceManager()
    await manager.addDataSource({
      id: 'mysql-options', name: 'mysql-options', type: 'mysql',
      connection: { host: 'db', database: 'erp' }, credentials: { username: 'u', password: 'p' },
      options: {
        autoConnect: false, timeout: 1000, retryAttempts: 1, readOnly: true, c6WriteTarget: false, genericQueryDisabled: false,
        k3Destination: false, apiMode: '', tenantId: 't', orgId: 'o', itemType: 'part', connectTimeout: 1234, debug: true,
      },
    }, { ownerId: 'alice' })
    await manager.connectDataSource('mysql-options')

    expect(complaints.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('invalid configuration option'))).toEqual([])
    expect(seen).toHaveLength(1)
    expect(seen[0].connectTimeout).toBe(1234)
    expect(seen[0]).not.toHaveProperty('debug')
  })
})
