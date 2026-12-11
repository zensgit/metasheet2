import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { query } from '../../src/db/pg'
import { adminDirectoryRouter } from '../../src/routes/admin-directory'
import * as directoryPinyin from '../../src/services/directory-pinyin'
import { usePinnedServer } from '../utils/pinned-server'

const FLAG = 'DIRECTORY_INTEGRATION_ACCOUNTS_PINYIN_SEARCH_ENABLED'
const RUN = `directory-account-pinyin-${randomUUID()}`
const LOCAL_USER_ID = `${RUN}-local-user`
const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip

itIfExpectDb('receives DATABASE_URL in the real PostgreSQL lane', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})

describeIfDb('admin directory integration account pinyin search', () => {
  const server = usePinnedServer()
  const integrationIds: string[] = []
  let integrationId: string
  let lateId: string
  let mixedId: string
  let literalId: string
  let localOnlyId: string
  let surnameId: string

  async function seedIntegration(tag: string): Promise<string> {
    const key = `${RUN}-${tag}`
    const { rows } = await query<{ id: string }>(
      'INSERT INTO directory_integrations (name, corp_id) VALUES ($1, $1) RETURNING id',
      [key],
    )
    integrationIds.push(rows[0].id)
    return rows[0].id
  }

  async function seedAccount(
    scope: string,
    tag: string,
    name: string,
    options: { email?: string; isActive?: boolean; unionId?: string } = {},
  ): Promise<string> {
    const key = `${RUN}-${tag}`
    const { rows } = await query<{ id: string }>(
      `INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name, email, is_active, union_id)
       SELECT i.id, i.corp_id, $2, $2, $3, $4, $5, $6 FROM directory_integrations i WHERE i.id = $1
       RETURNING id`,
      [scope, key, name, options.email ?? null, options.isActive ?? true, options.unionId ?? null],
    )
    return rows[0].id
  }

  function list(q: string, page = 1, pageSize = 50, role = 'admin') {
    return request(server.url())
      .get(`/api/admin/directory/integrations/${integrationId}/accounts`)
      .set('x-fixture-role', role)
      .query({ q, page, pageSize })
  }

  beforeAll(async () => {
    const app = express()
    app.use((req, _res, next) => {
      const role = req.header('x-fixture-role')
      if (role !== 'anonymous') {
        Object.assign(req, { user: { id: `${RUN}-${role}`, role } })
      }
      next()
    })
    app.use('/api/admin/directory', adminDirectoryRouter())
    server.setApp(app)

    integrationId = await seedIntegration('main')
    const other = await seedIntegration('other')
    await query(
      `INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name)
       SELECT i.id, i.corp_id, $2 || n, $2 || n, 'Fixture ' || n
       FROM directory_integrations i CROSS JOIN generate_series(1, 260) n
       WHERE i.id = $1`,
      [integrationId, `${RUN}-filler-`],
    )
    lateId = await seedAccount(integrationId, 'late', '欧阳娜', { isActive: false })
    mixedId = await seedAccount(integrationId, 'mixed', '欧阳纳Alex', { email: 'ouyangna@example.test' })
    literalId = await seedAccount(integrationId, 'email', 'Account by email', { email: 'OUYANGNA@example.test' })
    localOnlyId = await seedAccount(integrationId, 'local', 'Linked account', { unionId: '欧阳娜' })
    surnameId = await seedAccount(integrationId, 'surname', '单明')
    await seedAccount(other, 'outside', '欧阳娜', { email: 'ouyangna@example.test' })
    await query(
      'INSERT INTO users (id, username, name, password_hash) VALUES ($1, $1, $2, $3)',
      [LOCAL_USER_ID, '欧阳娜', 'fixture'],
    )
    await query(
      `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status)
       VALUES ($1, $2, 'linked')`,
      [localOnlyId, LOCAL_USER_ID],
    )
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })
  afterAll(async () => {
    await query('DELETE FROM directory_integrations WHERE id = ANY($1::uuid[])', [integrationIds])
    await query('DELETE FROM users WHERE id = $1', [LOCAL_USER_ID])
  })

  it('adds scoped surname and initials matches before pagination and counts overlapping matches once', async () => {
    vi.stubEnv(FLAG, 'true')
    const trailingUnfilteredPage = await list('', 6)
    expect(trailingUnfilteredPage.status).toBe(200)
    expect(trailingUnfilteredPage.body.data.total).toBe(265)
    expect(trailingUnfilteredPage.body.data.items.at(-1).id).toBe(lateId)

    const match = vi.spyOn(directoryPinyin, 'matchesDirectoryPinyin')
    for (const [page, id, name, isActive] of [
      [1, literalId, 'Account by email', true],
      [2, mixedId, '欧阳纳Alex', true],
      [3, lateId, '欧阳娜', false],
    ] as const) {
      const response = await list('ouyangna', page, 1)
      expect(response.status).toBe(200)
      expect({
        ...response.body.data,
        items: response.body.data.items.map((item: Record<string, unknown>) => ({
          id: item.id, name: item.name, isActive: item.isActive, linkStatus: item.linkStatus,
        })),
      }).toEqual({
        items: [{ id, name, isActive, linkStatus: 'unmatched' }],
        total: 3,
        page,
        pageSize: 1,
        query: 'ouyangna',
      })
    }

    expect(match.mock.calls.filter(([name]) => name === '欧阳娜')).toHaveLength(3)

    const pastLast = await list('ouyangna', 4, 1)
    expect(pastLast.body.data).toEqual({ items: [], total: 3, page: 4, pageSize: 1, query: 'ouyangna' })
    for (const [search, ids] of [
      [' Ouyang - Na ', [mixedId, lateId]],
      ['OYN', [mixedId, lateId]],
      ['Ouyang Na Alex', [mixedId]],
      ['SHAN M', [surnameId]],
    ] as const) {
      const response = await list(search)
      expect(response.status).toBe(200)
      expect(response.body.data.items.map((item: { id: string }) => item.id)).toEqual(ids)
      expect(response.body.data.total).toBe(ids.length)
    }
  })

  it('sees account renames and preserves literal local-user and external fields', async () => {
    vi.stubEnv(FLAG, 'true')
    expect((await list('欧阳娜')).body.data.items.map((item: { id: string }) => item.id)).toEqual([localOnlyId, lateId])
    expect((await list(LOCAL_USER_ID)).body.data.items.map((item: { id: string }) => item.id)).toEqual([localOnlyId])
    await query('UPDATE directory_accounts SET name = $2 WHERE id = $1', [lateId, '欧阳明'])
    try {
      const before = await list('OYN')
      expect(before.status).toBe(200)
      expect(before.body.data.items.map((item: { id: string }) => item.id)).toEqual([mixedId])
      const after = await list('OYM')
      expect(after.status).toBe(200)
      expect(after.body.data.items.map((item: { id: string }) => item.id)).toEqual([lateId])
    } finally {
      await query('UPDATE directory_accounts SET name = $2 WHERE id = $1', [lateId, '欧阳娜'])
    }
  })

  it('keeps omitted and inexact flag values on the literal search path', async () => {
    vi.stubEnv(FLAG, undefined)
    const baseline = await list('ouyangna')
    expect(baseline.status).toBe(200)
    expect(baseline.body.data.items.map((item: { id: string }) => item.id)).toEqual([literalId, mixedId])
    expect(baseline.body.data.total).toBe(2)
    for (const value of ['false', 'TRUE', ' true', '1']) {
      vi.stubEnv(FLAG, value)
      const response = await list('ouyangna')
      expect(response.status).toBe(200)
      expect(response.text).toBe(baseline.text)
    }
  })

  it.each([['anonymous', 401, 'UNAUTHENTICATED'], ['member', 403, 'FORBIDDEN']])(
    'rejects a %s before returning account candidates',
    async (role, status, code) => {
      vi.stubEnv(FLAG, 'true')
      const match = vi.spyOn(directoryPinyin, 'matchesDirectoryPinyin')
      const response = await list('ouyangna', 1, 50, role)
      expect(match).not.toHaveBeenCalled()
      expect(response.status).toBe(status)
      expect(response.body).toEqual({
        ok: false,
        error: { code, message: role === 'anonymous' ? 'Authentication required' : 'Admin access required' },
      })
    },
  )
})
