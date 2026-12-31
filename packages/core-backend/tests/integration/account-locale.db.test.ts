import { randomUUID } from 'node:crypto'
import * as bcrypt from 'bcryptjs'
import express from 'express'
import { sql, type Kysely } from 'kysely'
import { Client } from 'pg'
import request from 'supertest'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyRecycleMove, applyRecyclePurge } from '../../src/admin/user-recycle'
import { authService } from '../../src/auth/AuthService'
import { saveAccountLocale } from '../../src/auth/account-locale'
import { jwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import { transaction } from '../../src/auth/user-access-transaction'
import { db } from '../../src/db/db'
import { down, up } from '../../src/db/migrations/zzzz20261230124200_create_user_locale_preferences'
import { query } from '../../src/db/pg'
import { isMultiOrgStrict, markRequestStrict } from '../../src/org/multi-org-mode'
import { authRouter } from '../../src/routes/auth'
import { strictSessionOrgMiddleware } from '../../src/routes/strict-session-org-middleware'
import { usePinnedServer } from '../utils/pinned-server'

const pinned = usePinnedServer()
const path = '/api/auth/me/locale'
const get = (token: string) => request(pinned.url()).get(path).auth(token, { type: 'bearer' })
const put = (token: string, locale: string | null) => request(pinned.url()).put(path).auth(token, { type: 'bearer' }).send({ locale })
const answer = (locale: string | null) => ({ success: true, data: { locale } })

beforeAll(async () => {
  expect(process.env.EXPECT_DB).toBe('1')
  expect(process.env.RBAC_TOKEN_TRUST).toBe('false')
  expect(process.env.RBAC_BYPASS).toBe('false')
  const name = new URL(process.env.DATABASE_URL!).pathname.slice(1)
  expect(name).toMatch(/^(?:account_locale|admin_review)_synthetic(?:_[a-z0-9_]+)?$/)
  expect((await query('SELECT current_database() = $1 AS isolated', [name])).rows).toEqual([{ isolated: true }])
  pinned.setApp(express().use(express.json()).use((req, _res, next) => {
    markRequestStrict(req, isMultiOrgStrict(process.env, { buildCompleteOverride: true }))
    next()
  }).use(jwtAuthMiddleware).use(strictSessionOrgMiddleware()).use('/api/auth', authRouter))
})

beforeEach(() => { vi.stubEnv('ACCOUNT_LOCALE_ENABLED', 'true') })
afterEach(() => { vi.unstubAllEnvs() })

async function account(admin = false) {
  const id = `account_locale_${randomUUID()}`
  const password = randomUUID()
  await query(
    `INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active,
       activation_status, must_change_password, local_password_set)
     VALUES ($1, $1, $2, 'Synthetic', $3, $4, $5, TRUE, 'activated', FALSE, TRUE)`,
    [id, `${id}@example.test`, await bcrypt.hash(password, 4), admin ? 'admin' : 'user', admin],
  )
  const login = async (tenantId?: string) => {
    const session = await authService.login(id, password, tenantId ? { tenantId, multiOrgStrict: true } : {})
    if (session?.user.id !== id) throw new Error('SYNTHETIC_LOGIN_FAILED')
    return session.token
  }
  return { id, login, token: await login() }
}

async function stored(id: string) {
  return (await query('SELECT locale FROM user_locale_preferences WHERE user_id = $1', [id])).rows
}

describe('account language on isolated, migrated PostgreSQL', () => {
  it('shares a choice across sessions, never across accounts, and clearing removes the row', async () => {
    const first = await account(true)
    const second = await account()
    await get(first.token).expect(200, answer(null))
    await put(first.token, 'zh-CN').expect(200, answer('zh-CN'))
    const fresh = await first.login()
    expect(fresh !== first.token).toBe(true)
    await get(fresh).expect(200, answer('zh-CN'))
    await get(second.token).expect(200, answer(null))
    await get(first.token).query({ userId: second.id }).expect(400)
    await put(first.token, 'en').send({ userId: second.id }).expect(400)
    await put(second.token, 'en').expect(200, answer('en'))
    const list = await request(pinned.url()).get('/api/auth/users').auth(first.token, { type: 'bearer' }).query({ q: second.id }).expect(200)
    expect(list.body.data.items).toHaveLength(1)
    expect(list.body.data.items[0]).not.toHaveProperty('locale')
    await put(fresh, 'en').expect(200, answer('en'))
    expect(await stored(first.id)).toEqual([{ locale: 'en' }])
    await put(first.token, null).expect(200, answer(null))
    await get(fresh).expect(200, answer(null))
    expect(await stored(first.id)).toEqual([])
    expect(await stored(second.id)).toEqual([{ locale: 'en' }])
  })

  it('shares a personal choice between active organizations and respects strict membership checks', async () => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    const user = await account()
    const orgA = randomUUID()
    const orgB = randomUUID()
    for (const org of [orgA, orgB]) {
      await query("INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')", [org])
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [user.id, org])
    }
    const first = await user.login(orgA)
    const second = await user.login(orgB)
    await put(first, 'zh-CN').expect(200, answer('zh-CN'))
    await get(second).expect(200, answer('zh-CN'))
    await put(second, 'en').expect(200, answer('en'))
    await get(first).expect(200, answer('en'))
    await query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1 AND org_id = $2', [user.id, orgA])
    await get(first).expect(403)
    await put(first, 'zh-CN').expect(403)
    await get(second).expect(200, answer('en'))
    expect(await stored(user.id)).toEqual([{ locale: 'en' }])
  })

  it('refuses a blocked account write and preserves the previously saved value', async () => {
    const user = await account()
    await put(user.token, 'en').expect(200)
    const holder = new Client({ connectionString: process.env.DATABASE_URL })
    await holder.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id])
      await put(user.token, 'zh-CN').expect(503, { success: false, code: 'ACCOUNT_LOCALE_UNAVAILABLE' })
    } finally {
      await holder.query('ROLLBACK')
      await holder.end()
    }
    expect(await stored(user.id)).toEqual([{ locale: 'en' }])
    await query('UPDATE users SET must_change_password = TRUE WHERE id = $1', [user.id])
    await put(user.token, null).expect(403)
    expect(await stored(user.id)).toEqual([{ locale: 'en' }])
  })

  it('keeps the choice during recycle, removes it on final purge even when disabled and rejects a late save', async () => {
    const user = await account()
    const input = { userId: user.id, actorId: 'synthetic-operator', index: 0 }
    await put(user.token, 'zh-CN').expect(200)
    expect((await transaction(client => applyRecycleMove(client, { ...input, retentionDays: 30 }))).ok).toBe(true)
    await get(user.token).expect(401)
    expect(await saveAccountLocale(user.id, null)).toBeUndefined()
    expect(await stored(user.id)).toEqual([{ locale: 'zh-CN' }])
    vi.stubEnv('ACCOUNT_LOCALE_ENABLED', 'false')
    expect((await transaction(client => applyRecyclePurge(client, { ...input, passwordHash: 'synthetic-unusable' }))).ok).toBe(true)
    expect(await saveAccountLocale(user.id, 'en')).toBeUndefined()
    expect(await stored(user.id)).toEqual([])
  })

  it('enforces the locale constraint and refuses a nonempty rollback', async () => {
    const user = await account()
    await expect(query("INSERT INTO user_locale_preferences (user_id, locale) VALUES ($1, 'EN')", [user.id]))
      .rejects.toMatchObject({ code: '23514' })
    await put(user.token, 'en').expect(200)
    await expect(db.transaction().execute(async tx => {
      await down(tx as Kysely<unknown>)
      throw new Error('NONEMPTY_ROLLBACK_ACCEPTED')
    })).rejects.toMatchObject({ code: '55000', message: 'ACCOUNT_LOCALE_PREFERENCES_PRESENT' })
    expect(await stored(user.id)).toEqual([{ locale: 'en' }])
  })

  it('reverses an empty installation inside a disposable schema and transaction', async () => {
    const schema = sql.id(`locale_${randomUUID().replace(/-/g, '')}`)
    await expect(db.transaction().execute(async tx => {
      await sql`CREATE SCHEMA ${schema}`.execute(tx)
      await sql`SET LOCAL search_path TO ${schema}`.execute(tx)
      await up(tx as Kysely<unknown>)
      await down(tx as Kysely<unknown>)
      expect((await sql`SELECT to_regclass('user_locale_preferences') AS relation`.execute(tx)).rows).toEqual([{ relation: null }])
      throw new Error('ROLLBACK_DISPOSABLE_SCHEMA')
    })).rejects.toThrow('ROLLBACK_DISPOSABLE_SCHEMA')
  })
})
