import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { authService } from '../../src/auth/AuthService'
import { query } from '../../src/db/pg'
import { adminUsersRouter } from '../../src/routes/admin-users'

const app = express().use(adminUsersRouter())
const flag = 'ADMIN_USER_NAME_PINYIN_ENABLED'
const prefix = `account_search_${randomUUID()}_`
const admin = prefix + 'admin'
const ordinary = prefix + 'ordinary'
const delegate = prefix + 'delegate'
const first = prefix + 'target_a'
const second = prefix + 'target_b'
const inactive = prefix + 'inactive'
const role = prefix + 'member'
const integration = randomUUID()
const department = randomUUID()
let canClean = false

function list(actor: string, params: Record<string, string>) {
  const token = authService.createToken({
    id: actor, email: `${actor}@example.test`, name: 'Synthetic', role: actor === admin ? 'admin' : 'user',
    permissions: [], created_at: new Date(), updated_at: new Date(),
  })
  return request(app).get('/api/admin/users').query(params).auth(token, { type: 'bearer' })
}

const ids = (items: { id: string }[]) => items.map(item => item.id)

beforeAll(async () => {
  expect(new URL(process.env.DATABASE_URL ?? 'invalid:').pathname).toMatch(/^\/admin_review_synthetic(?:_[a-z0-9_]+)?$/)
  expect(process.env.RBAC_BYPASS).toBe('false')
  expect(process.env.RBAC_TOKEN_TRUST).toBe('false')
  canClean = true
  await query(`INSERT INTO roles(id, name) VALUES ('admin', 'Synthetic'), ('attendance_admin', 'Synthetic')
               ON CONFLICT DO NOTHING`)
  await query(`INSERT INTO users(id, password_hash, name, role, is_admin, is_active, created_at, deleted_at)
               VALUES ($1, '-', 'Synthetic admin', 'admin', TRUE, TRUE, NOW(), NULL),
                      ($2, '-', 'Synthetic staff', 'user', FALSE, TRUE, NOW(), NULL),
                      ($3, '-', 'Synthetic delegate', 'user', FALSE, TRUE, NOW(), NULL),
                      ($4, '-', '单秋雪', $7, FALSE, TRUE, '2000-01-01', NULL),
                      ($5, '-', '单秋学', $7, FALSE, TRUE, '2000-01-01', NULL),
                      ($6, '-', '单秋雪', 'observer', FALSE, FALSE, NOW(), NULL),
                      ($8, '-', '单秋雪', $7, FALSE, TRUE, NOW(), NOW())`,
    [admin, ordinary, delegate, first, second, inactive, role, prefix + 'deleted'])
  await query("INSERT INTO user_roles(user_id, role_id) VALUES ($1, 'admin'), ($2, 'attendance_admin')", [admin, delegate])
  await query("INSERT INTO user_orgs(user_id, org_id) VALUES ($1, 'search-a'), ($2, 'search-a'), ($3, 'search-b')", [delegate, first, second])
  await query(`INSERT INTO directory_integrations(id, org_id, provider, name, corp_id, sync_enabled)
               VALUES ($1::uuid, 'search-a', 'dingtalk', $1::text, $1::text, FALSE)`, [integration])
  await query('INSERT INTO directory_departments(id, integration_id, external_department_id, name) VALUES ($1::uuid, $2, $1::text, $1::text)', [department, integration])
  await query("INSERT INTO delegated_role_admin_scopes(admin_user_id, namespace, directory_department_id) VALUES ($1, 'attendance', $2)", [delegate, department])
  await query("INSERT INTO user_namespace_admissions(user_id, namespace, enabled) VALUES ($1, 'attendance', TRUE)", [first])
  await query(`INSERT INTO users(id, password_hash, name, role, department)
               SELECT $1 || n, '-', '李华' || n, $2, '单秋雪' FROM generate_series(1, 130) AS n`, [prefix, role])
})

afterEach(() => vi.unstubAllEnvs())

afterAll(async () => {
  if (!canClean) return
  await query('DELETE FROM directory_integrations WHERE id = $1', [integration])
  for (const table of ['user_roles', 'user_orgs']) {
    await query(`DELETE FROM ${table} WHERE starts_with(user_id, $1)`, [prefix])
  }
  await query('DELETE FROM users WHERE starts_with(id, $1)', [prefix])
})

describe('platform administrator account name search', () => {
  it('requires platform authorization with a real delegated department in another organization', async () => {
    vi.stubEnv(flag, 'true')
    const params = { q: 'shanqiuxue', orgId: 'search-b', meta: '1' }
    expect((await request(app).get('/api/admin/users').query(params)).status).toBe(401)
    for (const actor of [ordinary, delegate]) {
      const response = await list(actor, params)
      expect(response.status).toBe(403)
      expect(response.body).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'Admin access required' } })
    }
  })

  it('matches after the first page of candidates and applies status and namespace before pagination', async () => {
    vi.stubEnv(flag, 'true')
    const params = { q: 'SHAN QIU-XUE', role, accountStatus: 'active', meta: '1', pageSize: '1' }
    for (const [page, expected] of [['1', [first]], ['2', [second]], ['3', []]] as const) {
      const response = await list(admin, { ...params, page })
      expect(response.status).toBe(200)
      expect(ids(response.body.data.items)).toEqual(expected)
      expect(response.body.data.total).toBe(2)
      expect(response.body.data.roleOptions).toEqual([role, 'observer'].sort())
      expect(response.body.data.summary).toEqual({
        total: 3, accountEnabled: 2, dingtalkEnabled: 0, directoryLinked: 0,
        dingtalkOpenIdMissing: 0, dingtalkOpenIdGoverned: 0, dingtalkOpenIdPending: 0,
      })
    }
    const scoped = await list(admin, { ...params, q: 'SQX', admissionNamespace: 'attendance', admissionStatus: 'enabled' })
    expect(ids(scoped.body.data.items)).toEqual([first])
    expect(scoped.body.data.total).toBe(1)
    expect(scoped.body.data.summary.total).toBe(3)
    const disabled = await list(admin, { q: 'sqx', listFilter: 'account-disabled' })
    expect(ids(disabled.body.data.items)).toEqual([inactive])
    expect(disabled.body.data.total).toBe(1)
    const absent = await list(admin, { q: 'shanqiuxuenoresult', meta: '1' })
    expect([absent.body.data.items, absent.body.data.total, absent.body.data.summary.total, absent.body.data.roleOptions]).toEqual([[], 0, 0, []])
  })

  it('preserves the original text filters, pin and literal flag semantics', async () => {
    vi.stubEnv(flag, 'false')
    delete process.env[flag]
    const params = { q: 'shanqiuxue', meta: '1', userId: ordinary }
    const baseline = await list(admin, params)
    expect(ids(baseline.body.data.items)).toEqual([ordinary])
    expect(baseline.body.data.total).toBe(0)
    expect(baseline.body.data.pinUserIncluded).toBe(true)
    for (const value of ['false', 'TRUE', ' true', '1']) {
      vi.stubEnv(flag, value)
      expect((await list(admin, params)).body).toEqual(baseline.body)
    }
    for (const q of ['单秋雪', 'account_search_%', first, '']) {
      vi.stubEnv(flag, 'false')
      const original = await list(admin, { q, role, meta: '1' })
      expect(original.status).toBe(200)
      vi.stubEnv(flag, 'true')
      expect((await list(admin, { q, role, meta: '1' })).body).toEqual(original.body)
    }
  })

  it('unions existing text matches with mixed-script names and counts each account once', async () => {
    vi.stubEnv(flag, 'true')
    const mixed = prefix + 'mixed'
    const raw = prefix + 'raw'
    await query(`INSERT INTO users(id, name, username, password_hash, role)
                 VALUES ($1, '单秋Nova', 'shanqiunova-both', '-', $3),
                        ($2, 'Raw match', 'shanqiunova-raw', '-', $3)`, [mixed, raw, role])
    const response = await list(admin, { q: 'SHANQIUNOVA', role, sort: 'name', dir: 'asc', meta: '1' })
    expect(ids(response.body.data.items)).toEqual([raw, mixed])
    expect(response.body.data.total).toBe(2)
    expect(response.body.data.summary.total).toBe(2)
    await query('UPDATE users SET username = NULL WHERE id = $1', [mixed])
    expect(ids((await list(admin, { q: 'shanqiunova', role, sort: 'name', dir: 'asc' })).body.data.items)).toEqual([raw, mixed])
  })

  it('uses the current name on the next query after a rename', async () => {
    vi.stubEnv(flag, 'true')
    const id = prefix + 'rename'
    await query("INSERT INTO users(id, name, password_hash, role) VALUES ($1, '吕秋雪', '-', $2)", [id, role])
    expect(ids((await list(admin, { q: 'LÜ QIU XUE', role })).body.data.items)).toEqual([id])
    await query("UPDATE users SET name = '张明' WHERE id = $1", [id])
    expect((await list(admin, { q: 'lvqiuxue', role })).body.data.total).toBe(0)
    expect(ids((await list(admin, { q: 'zhangming', role })).body.data.items)).toEqual([id])
  })

  it('searches profile department pinyin through the existing page, role and admission filters', async () => {
    await query('UPDATE users SET department = $1 WHERE id = ANY($2::text[])', [
      '软件质量部', [first, second, inactive, prefix + 'deleted'],
    ])
    const params = { q: 'RUAN JIAN ZHI LIANG BU', role, accountStatus: 'active', pageSize: '1', meta: '1' }
    vi.stubEnv(flag, 'false')
    const off = await list(admin, params).expect(200)
    expect(ids(off.body.data.items)).toEqual([])
    expect(off.body.data.total).toBe(0)

    vi.stubEnv(flag, 'true')
    const pageOne = await list(admin, params).expect(200)
    expect(ids(pageOne.body.data.items)).toEqual([first])
    expect(pageOne.body.data.total).toBe(2)
    expect(pageOne.body.data.summary.total).toBe(3)
    expect(pageOne.body.data.roleOptions).toEqual([role, 'observer'].sort())
    const pageTwo = await list(admin, { ...params, q: 'rjzlb', page: '2' }).expect(200)
    expect(ids(pageTwo.body.data.items)).toEqual([second])
    expect(pageTwo.body.data.total).toBe(2)
    const admitted = await list(admin, { ...params, q: 'rjzlb', admissionNamespace: 'attendance', admissionStatus: 'enabled' }).expect(200)
    expect(ids(admitted.body.data.items)).toEqual([first])
    expect(admitted.body.data.total).toBe(1)
    await list(delegate, { q: 'rjzlb' }).expect(403)

    await query('UPDATE users SET department = $1 WHERE id = $2', ['测试部', first])
    const renamed = await list(admin, { ...params, q: 'rjzlb' }).expect(200)
    expect(ids(renamed.body.data.items)).toEqual([second])
    expect(renamed.body.data.total).toBe(1)
  })

})
