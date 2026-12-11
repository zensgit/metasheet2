import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { query } from '../../src/db/pg'
import { listApprovalDepartments, searchDirectoryUsers } from '../../src/services/approval-directory'

if (!process.env.DATABASE_URL) throw new Error('approval department search requires DATABASE_URL')

const anchor = randomUUID()
const other = randomUUID()
const target = randomUUID()
const flag = 'APPROVAL_DEPARTMENT_PINYIN_ENABLED'

describe('approval department directory pinyin', () => {
  beforeAll(async () => {
    for (const id of [anchor, other]) {
      await query(`INSERT INTO directory_integrations (id, org_id, name, corp_id) VALUES ($1, $2, $2, $2)`, [id, `approval-pinyin-${id}`])
    }
    await query(`INSERT INTO directory_departments (integration_id,external_department_id,name,full_path,is_active)
      SELECT $1, i::text, '部门' || i, 'a' || i, true FROM generate_series(1,260) i`, [anchor])
    await query(`INSERT INTO directory_departments (id,integration_id,external_department_id,name,full_path,is_active)
      VALUES ($1,$2,'rare','研发部','z/研发部',true),($3,$2,'old','研发部','a/研发部',false),($4,$5,'foreign','研发部','a/研发部',true)`,
    [target, anchor, randomUUID(), randomUUID(), other])
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await query('DELETE FROM directory_departments WHERE integration_id = ANY($1::uuid[])', [[anchor, other]])
    await query('DELETE FROM directory_integrations WHERE id = ANY($1::uuid[])', [[anchor, other]])
  })
  it('finds late phonetic matches only in the active integration directory', async () => {
    vi.stubEnv(flag, 'true')
    const expected = [{ id: target, name: '研发部', fullPath: 'z/研发部', hasChildren: false }]
    for (const term of ['yanfabu', 'YFB', 'z/研发', '研发部']) {
      expect(await listApprovalDepartments(anchor, term, 1)).toEqual(expected)
    }
    expect(await listApprovalDepartments(anchor, 'yfb', 1, target)).toEqual([])
  })
  it('retains literal-only search when disabled or misconfigured', async () => {
    for (const value of ['false', 'TRUE']) {
      vi.stubEnv(flag, value)
      expect(await listApprovalDepartments(anchor, 'yfb', 20)).toEqual([])
    }
  })
})

describe('approval user directory pinyin', () => {
  const userIds = Array.from({ length: 4 }, () => randomUUID()).sort()
  const role = randomUUID()
  const name = '单明'
  const option = (id: string) => ({ id, name, email: `${id}@example.test` })

  beforeAll(async () => {
    for (const [index, id] of userIds.entries()) {
      await query(`INSERT INTO users(id, email, name, password_hash, role, is_active, deleted_at)
        VALUES ($1, $2, $3, 'x', 'user', $4, $5)`,
      [id, option(id).email, name, index !== 2, index === 3 ? new Date() : null])
    }
    await query('INSERT INTO roles (id, name) VALUES ($1, $1)', [role])
    await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [userIds[1], role])
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await query('DELETE FROM user_roles WHERE role_id = $1', [role])
    await query('DELETE FROM roles WHERE id = $1', [role])
    await query('DELETE FROM users WHERE id = ANY($1::text[])', [userIds])
  })
  it('retains both user and role constraints, active state and a stable order across homonyms', async () => {
    vi.stubEnv('APPROVAL_USER_PINYIN_ENABLED', 'true')
    const scope = { userIds }
    expect(await searchDirectoryUsers('shanming', 20, scope)).toEqual(userIds.slice(0, 2).map(option))
    expect(await searchDirectoryUsers('SM', 1, scope)).toEqual([option(userIds[0])])
    expect(await searchDirectoryUsers('SM', 1, { roleIds: [role] })).toEqual([option(userIds[1])])
    expect(await searchDirectoryUsers('SM', 1, { userIds: [userIds[0]], roleIds: [role] })).toEqual([])
  })
  it('keeps literal lookup available with the phonetic flag off', async () => {
    vi.stubEnv('APPROVAL_USER_PINYIN_ENABLED', 'TRUE')
    expect(await searchDirectoryUsers('shanming', 20, { userIds })).toEqual([])
    expect(await searchDirectoryUsers(userIds[1], 1, { userIds })).toEqual([option(userIds[1])])
  })
})
