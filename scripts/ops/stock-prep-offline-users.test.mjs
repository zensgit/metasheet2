import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, statSync, rmSync, chmodSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { settings, saveAccounts, readAccounts, verifyRoles, seedAccounts } from './stock-prep-offline-users.mjs'

const env = {
  OFFLINE_CASE: 'alpha', OFFLINE_DIR: '/instance', OFFLINE_TENANT: 'default',
  OFFLINE_API: 'http://127.0.0.1:8900/api',
  DATABASE_URL: 'postgresql://metasheet:' + '1'.repeat(64) + '@postgres:5432/metasheet?sslmode=disable',
}

test('only the named offline stack and two cases are accepted', () => {
  assert.equal(settings(env).project, 'SYN-PROJ-0001')
  assert.equal(settings({ ...env, OFFLINE_CASE: 'beta' }).project, 'SYN-PROJ-0002')
  for (const changed of [
    { OFFLINE_CASE: 'wrong' }, { OFFLINE_DIR: '/tmp' }, { OFFLINE_TENANT: 'other' },
    { OFFLINE_API: 'https://example.invalid' }, { DATABASE_URL: env.DATABASE_URL + '&host=other' },
    { DATABASE_URL: env.DATABASE_URL.replace('@postgres', '@other') },
  ]) assert.throws(() => settings({ ...env, ...changed }), /INSTANCE/)
})

function local(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-users-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { ...settings(env), file: join(dir, 'accounts.json') }
}

test('credentials are private, case-bound and never replaced', t => {
  const config = local(t)
  const users = saveAccounts(config)
  assert.equal(statSync(config.file).mode & 0o777, 0o600)
  assert.equal(new Set(Object.values(users).map(u => u.password)).size, 4)
  const before = readFileSync(config.file)
  assert.throws(() => saveAccounts(config))
  assert.deepEqual(readFileSync(config.file), before)
  assert.deepEqual(readAccounts(config), users)
  assert.throws(() => readAccounts({ ...config, variant: 'beta' }))
  const alias = config.file + '.alias'
  symlinkSync(config.file, alias)
  assert.throws(() => readAccounts({ ...config, file: alias }))
  chmodSync(config.file, 0o644)
  assert.throws(() => readAccounts(config))
})

test('occupied database rolls back before generating credentials or writing users', async t => {
  const config = local(t)
  const statements = []
  await assert.rejects(seedAccounts(config, async sql => {
    statements.push(sql)
    return { rows: [{ fresh: false }] }
  }), /EMPTY_DATABASE/)
  assert.equal(statements.at(-1), 'ROLLBACK')
  assert.ok(!statements.some(sql => /INSERT/.test(sql)))
  assert.throws(() => statSync(config.file), { code: 'ENOENT' })
})

const forbidden = { status: 403, body: { ok: false, error: { code: 'FORBIDDEN' } } }
function reply(role, path, method) {
  const ok = data => ({ status: 200, body: { ok: true, data } })
  if (path === 'preflight') return ok({ ready: true })
  if (path === 'customer-packs') return role === 'admin' ? ok({ packCount: 1 }) : forbidden
  if (path.endsWith('/pilot')) return ['manager', 'admin'].includes(role) ? ok({ status: 'active' }) : forbidden
  if (role === 'reader') return forbidden
  assert.equal(method, 'GET')
  if (path.includes('0002')) return ok({ status: 'absent', sheetId: null })
  return ok({ status: 'active', sheetId: 'synthetic', may: { archive: true } })
}

test('positive role probes must pass and denied writes must be real authorization failures', async () => {
  const config = settings(env)
  await verifyRoles(config, reply)
  for (const wrong of [
    { status: 200, body: { ok: true } }, { status: 401 }, { status: 403, body: { ok: false, error: { code: 'OTHER' } } },
  ]) {
    await assert.rejects(verifyRoles(config, (role, path, method) =>
      role === 'reader' && method === 'POST' ? wrong : reply(role, path, method)))
  }
  await assert.rejects(verifyRoles(config, (role, path, method) =>
    role === 'manager' && path.endsWith('/pilot') ? forbidden : reply(role, path, method)))
  await assert.rejects(verifyRoles(config, (role, path, method) =>
    reply(role, path.replace('0002', '0001'), method)))
})
