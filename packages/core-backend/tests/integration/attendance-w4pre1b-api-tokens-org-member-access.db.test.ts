/**
 * W4-PRE-1b item E follow-up (#4526 review, P3) — `api-tokens.ts`'s `requireOrgMemberAccess`
 * (the dual `user_orgs.is_active=true AND users.is_active=true` filter added for item E) proven
 * through the REAL endpoint (`GET /api/multitable/dingtalk-groups?orgId=...`) against a REAL
 * Postgres. The PR's own regression coverage for this exact fix
 * (`dingtalk-group-destination-routes.api.test.ts`) only asserts the literal SQL TEXT was passed
 * to a MOCKED `query` — it cannot catch a wrong JOIN condition or a swapped `AND`/`OR` that still
 * happens to contain the same substrings. This file drives the real SQL against real rows instead.
 *
 * Auth: only the session-auth middleware is stubbed (reads the caller's id from a test-only
 * header so each test can use its own NS-scoped user, matching the `multitable-oapi-token-
 * create-scope.api.test.ts` precedent). A second test-only header sets the role. The rule is the
 * same for every role: an organization's groups and delivery records need an active membership of
 * that organization, so requests with and without `role: 'admin'` all reach
 * `requireOrgMemberAccess`'s own `user_orgs`/`users` query.
 */
import express, { type Express } from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/middleware/auth', () => {
  const authenticate = (req: { headers: Record<string, unknown>; user?: unknown }, _res: unknown, next: () => void) => {
    const testUserId = req.headers['x-test-user-id']
    const testRole = req.headers['x-test-role']
    req.user = {
      id: typeof testUserId === 'string' ? testUserId : '',
      ...(typeof testRole === 'string' ? { role: testRole } : {}),
    }
    next()
  }
  return { authenticate, authMiddleware: authenticate, default: authenticate }
})

import { apiTokensRouter } from '../../src/routes/api-tokens'
import { query } from '../../src/db/pg'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const TS = Date.now()
const NS = `w4pre1boma${TS}`
const ORG = `${NS}-org`
const OTHER_ORG = `${NS}-org-b`

describeIfDatabase('W4-PRE-1b item E — api-tokens.ts requireOrgMemberAccess dual is_active filter (real DB, real endpoint)', () => {
  let app: Express
  const userIds: string[] = []
  const destinationIds: string[] = []

  async function seedUser(tag: string, isActive: boolean): Promise<string> {
    const id = `${NS}-u-${tag}`
    await query(
      `INSERT INTO users (id, email, username, name, password_hash, role, permissions, is_active, is_admin, created_at, updated_at)
       VALUES ($1, $2, $3, 'Fixture', 'x', 'user', '[]'::jsonb, $4, false, NOW(), NOW())`,
      [id, `${id}@example.test`, id, isActive],
    )
    userIds.push(id)
    return id
  }

  async function seedMembership(userId: string, isActive: boolean, orgId = ORG): Promise<void> {
    await query(
      `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)`,
      [userId, orgId, isActive],
    )
  }

  async function seedOrgDestination(tag: string, orgId: string): Promise<string> {
    const id = `${NS}-d-${tag}`
    await query(
      `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, enabled, org_id, created_by)
       VALUES ($1, 'Fixture group', 'https://oapi.dingtalk.com/robot/send?access_token=fixture', true, $2, 'fixture-creator')`,
      [id, orgId],
    )
    destinationIds.push(id)
    return id
  }

  async function readDestination(id: string): Promise<unknown> {
    return (await query('SELECT * FROM dingtalk_group_destinations WHERE id = $1', [id])).rows[0]
  }

  function listAsAdmin(userId: string, orgId: string) {
    return request(app)
      .get('/api/multitable/dingtalk-groups')
      .query({ orgId })
      .set('x-test-user-id', userId)
      .set('x-test-role', 'admin')
  }

  function renameAsAdmin(userId: string, destinationId: string, orgId: string) {
    return request(app)
      .patch(`/api/multitable/dingtalk-groups/${destinationId}`)
      .query({ orgId })
      .set('x-test-user-id', userId)
      .set('x-test-role', 'admin')
      .send({ name: 'Renamed group' })
  }

  beforeAll(() => {
    app = express()
    app.use(express.json())
    app.use(apiTokensRouter())
  })

  afterAll(async () => {
    if (destinationIds.length) {
      await query(`DELETE FROM dingtalk_group_destinations WHERE id = ANY($1::text[])`, [destinationIds])
    }
    if (userIds.length) {
      await query(`DELETE FROM user_orgs WHERE user_id = ANY($1::text[])`, [userIds])
      await query(`DELETE FROM users WHERE id = ANY($1::text[])`, [userIds])
    }
  })

  it('active user_orgs + active user → passes the gate (200, not 403)', async () => {
    const userId = await seedUser('active', true)
    await seedMembership(userId, true)

    const res = await request(app)
      .get('/api/multitable/dingtalk-groups')
      .query({ orgId: ORG })
      .set('x-test-user-id', userId)

    expect(res.status).toBe(200)
    expect(res.body?.ok).toBe(true)
  })

  it('active user_orgs + DEACTIVATED user (users.is_active=false) → 403 FORBIDDEN — the exact item-E defect', async () => {
    const userId = await seedUser('deactivated', false)
    await seedMembership(userId, true)

    const res = await request(app)
      .get('/api/multitable/dingtalk-groups')
      .query({ orgId: ORG })
      .set('x-test-user-id', userId)

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
  })

  it('DEACTIVATED user_orgs (is_active=false) + active user → 403 FORBIDDEN — pre-existing leg, still correct', async () => {
    const userId = await seedUser('unbound', true)
    await seedMembership(userId, false)

    const res = await request(app)
      .get('/api/multitable/dingtalk-groups')
      .query({ orgId: ORG })
      .set('x-test-user-id', userId)

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
  })

  it('no user_orgs row at all → 403 FORBIDDEN', async () => {
    const userId = await seedUser('nomembership', true)

    const res = await request(app)
      .get('/api/multitable/dingtalk-groups')
      .query({ orgId: ORG })
      .set('x-test-user-id', userId)

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
  })

  it('administrator with an active membership → 200 and the group of that organization is listed', async () => {
    const userId = await seedUser('admin-active', true)
    await seedMembership(userId, true)
    const destinationId = await seedOrgDestination('listed', ORG)

    const res = await listAsAdmin(userId, ORG)

    expect(res.status).toBe(200)
    expect(res.body.data.destinations.map((item: { id: string }) => item.id)).toEqual([destinationId])
  })

  it('administrator with no membership row → 403 FORBIDDEN', async () => {
    const userId = await seedUser('admin-nomembership', true)

    const res = await listAsAdmin(userId, ORG)

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
  })

  it('administrator with a deactivated membership row → 403 FORBIDDEN', async () => {
    const userId = await seedUser('admin-unbound', true)
    await seedMembership(userId, false)

    const res = await listAsAdmin(userId, ORG)

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
  })

  it('administrator who is a member of one organization and names another → 403 FORBIDDEN', async () => {
    const userId = await seedUser('admin-other-org', true)
    await seedMembership(userId, true)

    const res = await listAsAdmin(userId, OTHER_ORG)

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
  })

  it('PATCH changes a stored group for an administrator of its organization and leaves it unchanged for one of another', async () => {
    const outsiderId = await seedUser('admin-patch-other-org', true)
    await seedMembership(outsiderId, true)
    const memberId = await seedUser('admin-patch-member', true)
    await seedMembership(memberId, true, OTHER_ORG)
    const destinationId = await seedOrgDestination('patched', OTHER_ORG)
    const before = await readDestination(destinationId)

    const refused = await renameAsAdmin(outsiderId, destinationId, OTHER_ORG)

    expect(await readDestination(destinationId)).toEqual(before)
    expect(refused.status).toBe(403)
    expect(refused.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })

    const accepted = await renameAsAdmin(memberId, destinationId, OTHER_ORG)

    expect(accepted.status).toBe(200)
    expect(await readDestination(destinationId)).toMatchObject({ name: 'Renamed group', org_id: OTHER_ORG })
  })
})
