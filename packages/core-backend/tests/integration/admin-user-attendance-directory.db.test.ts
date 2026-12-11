import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { authService } from '../../src/auth/AuthService'
import { query } from '../../src/db/pg'
import { authenticate } from '../../src/middleware/auth'
import { attendanceAdminRouter } from '../../src/routes/attendance-admin'

const flag = 'ATTENDANCE_USER_DIRECTORY_PINYIN_ENABLED'
const prefix = `attendance-pinyin-${randomUUID()}-`
const orgA = prefix + 'a'
const orgB = prefix + 'b'
const app = express()
app.use(authenticate)
app.use(attendanceAdminRouter())
const server = createServer(app)

function search(actor: string, options: Record<string, string | number>) {
  const id = prefix + actor
  const token = authService.createToken({
    id, name: actor, email: `${id}@example.test`, role: actor === 'platform' ? 'admin' : 'user',
    permissions: [], created_at: new Date(), updated_at: new Date(),
  })
  return request(server).get('/api/attendance-admin/users/search').auth(token, { type: 'bearer' }).query(options)
}

function page(q: string, page = 1) {
  return search('delegate', { orgId: orgA, q, page, pageSize: 1 }).expect(200)
}

const created = '2001-01-01T00:00:00.000Z'
function expectedPerson(suffix: string, name = '单芊', isActive = true) {
  return {
    id: prefix + suffix, name, email: null, employeeNo: null, department: null,
    created_at: created, is_active: isActive,
  }
}

let seeded = false
beforeAll(async () => {
  expect(process.env.EXPECT_DB).toBe('1')
  expect(new URL(process.env.DATABASE_URL!).pathname).toMatch(/^\/admin_review_synthetic(?:_[a-z0-9_]+)?$/)
  expect(process.env.RBAC_BYPASS).toBe('false')
  expect(process.env.RBAC_TOKEN_TRUST).toBe('false')
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  seeded = true
  await query(
    `INSERT INTO users (id, name, role, is_admin, password_hash, is_active, created_at, deleted_at, purged_at)
     SELECT $1 || suffix, name, CASE WHEN suffix = 'platform' THEN 'admin' ELSE 'user' END,
            suffix = 'platform', 'unused', suffix <> 'inactive', $2::timestamptz,
            CASE WHEN suffix = 'deleted' THEN now() END, CASE WHEN suffix = 'purged' THEN now() END
     FROM (VALUES ('delegate', 'Delegate'), ('ordinary', 'Ordinary'), ('platform', 'Platform'),
                  ('a1', '单芊'), ('a2', '单芊'), ('foreign', '单芊'), ('lost', '单芊'),
                  ('inactive', '单芊'), ('deleted', '单芊'), ('purged', '单芊')) person(suffix, name)`,
    [prefix, created],
  )
  await query(`INSERT INTO users(id, name, password_hash)
               SELECT $1 || 'filler-' || n, '测试工程' || n, 'unused' FROM generate_series(1, 270) n`, [prefix])
  await query(`INSERT INTO user_orgs(user_id, org_id, is_active)
               SELECT id, CASE WHEN id = $1 || 'foreign' THEN $3 ELSE $2 END, id <> $1 || 'lost'
               FROM users WHERE starts_with(id, $1)`, [prefix, orgA, orgB])
  await query(`INSERT INTO user_roles(user_id, role_id) VALUES ($1, 'attendance_admin'), ($2, 'admin')`,
    [prefix + 'delegate', prefix + 'platform'])
  await query(`INSERT INTO user_namespace_admissions(user_id, namespace, enabled)
               VALUES ($1, 'attendance', true)`, [prefix + 'delegate'])
})

beforeEach(() => vi.stubEnv(flag, 'true'))
afterEach(() => vi.unstubAllEnvs())
afterAll(async () => {
  if (!seeded) return
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  await query('DELETE FROM user_roles WHERE starts_with(user_id, $1)', [prefix])
  await query('DELETE FROM user_orgs WHERE starts_with(user_id, $1)', [prefix])
  await query('DELETE FROM users WHERE starts_with(id, $1)', [prefix])
})

describe('attendance authorized directory name search', () => {
  it('counts org matches beyond the cursor batch and pages ties consistently', async () => {
    for (const q of ['SHAN QIAN', 'sq']) {
      const first = await page(q)
      const second = await page(q, 2)
      expect(first.body).toEqual({ ok: true, data: { matchMode: 'pinyin', items: [expectedPerson('a1')], total: 2, page: 1, pageSize: 1 } })
      expect(second.body).toEqual({ ok: true, data: { matchMode: 'pinyin', items: [expectedPerson('a2')], total: 2, page: 2, pageSize: 1 } })
    }
    expect((await page('sq', 3)).body.data).toEqual({ matchMode: 'pinyin', items: [], total: 2, page: 3, pageSize: 1 })
  })

  it('requires attendance permission and active membership in the requested org, including for pinyin', async () => {
    await search('ordinary', { orgId: orgA, q: 'shanqian' }).expect(403)
    await search('delegate', { orgId: orgB, q: 'shanqian' }).expect(403)
    await search('delegate', { scope: 'global', q: 'shanqian' }).expect(403)
    await search('platform', { orgId: orgB, q: 'shanqian' }).expect(403)
    await search('delegate', { scope: 'unrecognized', q: 'shanqian' }).expect(400)
    await search('platform', { scope: 'global', orgId: orgA, q: 'shanqian' }).expect(400)
    await search('platform', { q: 'shanqian' }).expect(400)
  })

  it('retains global inactive and non-member matches and the platform projection', async () => {
    const { body } = await search('platform', { scope: 'global', q: 'shanqian' }).expect(200)
    expect(body).toEqual({ ok: true, data: {
      items: ['a1', 'a2', 'foreign', 'inactive', 'lost'].map(suffix => ({
        ...expectedPerson(suffix, '单芊', suffix !== 'inactive'), role: 'user', is_admin: false, last_login_at: null,
      })),
      matchMode: 'pinyin', total: 5, page: 1, pageSize: 20,
    } })
  })

  it('retains literal field matches, reads name changes and revocation on subsequent searches', async () => {
    await query(`UPDATE users SET name = '单林A', username = 'profilealias', mobile = '5550100', employee_no = 'ATT_%', department = 'Support' WHERE id = $1`, [prefix + 'a2'])
    try {
      for (const q of ['profilealias', '5550100', 'ATT_%', 'support', 'shanlina', 'sla', prefix + 'a2']) {
        const { body } = await page(q)
        expect(body.data.items.map((item: { id: string }) => item.id)).toEqual([prefix + 'a2'])
        expect(body.data.total).toBe(1)
      }
      expect((await page('shanqian')).body.data.total).toBe(1)
      await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', [prefix + 'a2', orgA])
      expect((await page('shanlina')).body.data).toEqual({ matchMode: 'pinyin', items: [], total: 0, page: 1, pageSize: 1 })
    } finally {
      await query(`UPDATE users SET name = '单芊', username = NULL, mobile = NULL, employee_no = NULL, department = NULL WHERE id = $1`, [prefix + 'a2'])
      await query('UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2', [prefix + 'a2', orgA])
    }
  })

  it('matches current department text, full pinyin and initials within the authorized membership', async () => {
    const ids = [prefix + 'a2', prefix + 'foreign']
    await query(`UPDATE users SET department = '单元车间' WHERE id = ANY($1::text[])`, [ids])
    try {
      for (const q of ['单元车间', 'dan yuan che jian', 'dycj']) {
        const { body } = await page(q)
        expect(body.data.items).toEqual([{ ...expectedPerson('a2'), department: '单元车间' }])
        expect(body.data.total).toBe(1)
      }
      expect((await page('shanyuanchejian')).body.data.total).toBe(0)
      vi.stubEnv(flag, 'false')
      expect((await page('dycj')).body.data).toEqual({ items: [], total: 0, page: 1, pageSize: 1 })
      expect((await page('单元车间')).body.data.items).toEqual([{ ...expectedPerson('a2'), department: '单元车间' }])

      vi.stubEnv(flag, 'true')
      await query(`UPDATE users SET department = '计划部' WHERE id = $1`, [ids[0]])
      expect((await page('dycj')).body.data.total).toBe(0)
      expect((await page('jhb')).body.data.items).toEqual([{ ...expectedPerson('a2'), department: '计划部' }])
    } finally {
      await query('UPDATE users SET department = NULL WHERE id = ANY($1::text[])', [ids])
    }
  })

  it('only enables the named flag for the exact literal true and preserves the Chinese response', async () => {
    const literal = await search('delegate', { orgId: orgA, q: '单芊' }).expect(200)
    for (const q of ['', 'ATT_%', '5550100', '单芊']) {
      expect((await page(q)).body.data).not.toHaveProperty('matchMode')
    }
    expect(literal.body.data.total).toBe(2)
    expect(literal.body.data.items.map((item: { id: string }) => item.id).sort()).toEqual([prefix + 'a1', prefix + 'a2'])
    for (const value of [undefined, 'TRUE', '1', ' true', 'false']) {
      if (value === undefined) delete process.env[flag]
      else vi.stubEnv(flag, value)
      expect((await page('shanqian')).body).toEqual({ ok: true, data: { items: [], total: 0, page: 1, pageSize: 1 } })
      expect((await search('delegate', { orgId: orgA, q: '单芊' }).expect(200)).text).toBe(literal.text)
    }
  })
})
