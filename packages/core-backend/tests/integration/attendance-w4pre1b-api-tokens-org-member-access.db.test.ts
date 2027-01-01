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
 *
 * The second describe holds the same membership rule for the send history of one automation rule
 * (`GET /sheets/:sheetId/automations/:ruleId/dingtalk-group-deliveries`), administrators included.
 * The auth note above is about the first describe; the second sets the caller's role as well.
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

import { setAutomationServiceInstance, type AutomationService } from '../../src/multitable/automation-service'
import { apiTokensRouter } from '../../src/routes/api-tokens'
import { univerMetaRouter } from '../../src/routes/univer-meta'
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

type DeliverySeed = { key: string; destination: string; minutesAgo: number }
type ListedDelivery = { id: string; destinationId: string; destinationName?: string; content: string }

describeIfDatabase('automation rule DingTalk group send history — organization groups are listed for active members only (real DB, real endpoint)', () => {
  const HNS = `${NS}-hist`
  const ORG_A = `${HNS}-org-a`
  const ORG_B = `${HNS}-org-b`
  const SHEET = `${HNS}-sheet`
  const MIXED_RULE = `${HNS}-rule-mixed`
  const LOCAL_RULE = `${HNS}-rule-local`
  const DEST = { orgA: `${HNS}-dest-org-a`, orgB: `${HNS}-dest-org-b`, sheet: `${HNS}-dest-sheet`, private: `${HNS}-dest-private` }
  // Newest first. The organization rows are the newest, so a limit applied before the rule would use them up.
  const MIXED: DeliverySeed[] = [
    { key: 'a2', destination: DEST.orgA, minutesAgo: 1 },
    { key: 'b1', destination: DEST.orgB, minutesAgo: 2 },
    { key: 'a1', destination: DEST.orgA, minutesAgo: 3 },
    { key: 'sheet1', destination: DEST.sheet, minutesAgo: 4 },
    { key: 'private1', destination: DEST.private, minutesAgo: 5 },
  ]
  const LOCAL: DeliverySeed[] = [
    { key: 'local-sheet', destination: DEST.sheet, minutesAgo: 1 },
    { key: 'local-private', destination: DEST.private, minutesAgo: 2 },
  ]
  const USERS = {
    memberA: `${HNS}-member-a`,
    memberB: `${HNS}-member-b`,
    noMembership: `${HNS}-no-membership`,
    inactiveMembership: `${HNS}-inactive-membership`,
    deactivatedAccount: `${HNS}-deactivated-account`,
    adminMember: `${HNS}-admin-member`,
    adminNoMembership: `${HNS}-admin-no-membership`,
  }
  type Caller = { id?: string; role?: string; perms: string[] }
  const automationUser = (id: string): Caller => ({ id, perms: ['workflow:write'] })
  const administrator = (id?: string): Caller => ({ ...(id ? { id } : {}), role: 'admin', perms: [] })

  let app: Express
  let caller: Caller

  async function history(as: Caller, ruleId = MIXED_RULE, limit?: number): Promise<ListedDelivery[]> {
    caller = as
    const res = await request(app)
      .get(`/api/multitable/sheets/${SHEET}/automations/${ruleId}/dingtalk-group-deliveries`)
      .query(limit === undefined ? {} : { limit })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, data: { deliveries: expect.any(Array) } })
    return res.body.data.deliveries
  }

  const keys = (rows: ListedDelivery[]) => rows.map((row) => row.id.slice(`${HNS}-dlv-`.length))

  beforeAll(async () => {
    for (const [userId, isActive, isAdmin] of [
      [USERS.memberA, true, false],
      [USERS.memberB, true, false],
      [USERS.noMembership, true, false],
      [USERS.inactiveMembership, true, false],
      [USERS.deactivatedAccount, false, false],
      [USERS.adminMember, true, true],
      [USERS.adminNoMembership, true, true],
    ] as const) {
      await query(
        `INSERT INTO users (id, email, username, name, password_hash, role, permissions, is_active, is_admin)
         VALUES ($1, $2, $1, 'Fixture', 'x', $3, '[]'::jsonb, $4, $5)`,
        [userId, `${userId}@example.test`, isAdmin ? 'admin' : 'user', isActive, isAdmin],
      )
    }
    for (const [userId, orgId, isActive] of [
      [USERS.memberA, ORG_A, true],
      [USERS.memberB, ORG_B, true],
      [USERS.inactiveMembership, ORG_A, false],
      [USERS.deactivatedAccount, ORG_A, true],
      [USERS.adminMember, ORG_A, true],
    ] as const) {
      await query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, $3)`, [userId, orgId, isActive])
    }

    await query(`INSERT INTO meta_sheets (id, name) VALUES ($1, 'Send history sheet')`, [SHEET])
    for (const ruleId of [MIXED_RULE, LOCAL_RULE]) {
      await query(
        `INSERT INTO automation_rules (id, sheet_id, trigger_type, action_type) VALUES ($1, $2, 'record.created', 'send_dingtalk_group_message')`,
        [ruleId, SHEET],
      )
    }
    for (const [id, sheetId, orgId] of [
      [DEST.orgA, null, ORG_A],
      [DEST.orgB, null, ORG_B],
      [DEST.sheet, SHEET, null],
      [DEST.private, null, null],
    ] as const) {
      await query(
        `INSERT INTO dingtalk_group_destinations (id, name, webhook_url, created_by, sheet_id, org_id)
         VALUES ($1, $2, 'https://example.test/robot', $3, $4, $5)`,
        [id, `${id} name`, `${HNS}-creator`, sheetId, orgId],
      )
    }
    for (const [ruleId, seeds] of [[MIXED_RULE, MIXED], [LOCAL_RULE, LOCAL]] as const) {
      for (const seed of seeds) {
        await query(
          `INSERT INTO dingtalk_group_deliveries (id, destination_id, source_type, subject, content, success, automation_rule_id, created_at)
           VALUES ($1, $2, 'automation', $3, $4, true, $5, NOW() - make_interval(mins => $6))`,
          [`${HNS}-dlv-${seed.key}`, seed.destination, `subject ${seed.key}`, `content ${seed.key}`, ruleId, seed.minutesAgo],
        )
      }
    }

    // Only the rule lookup is supplied; the list itself is the route's own query on the real tables.
    setAutomationServiceInstance({
      getRule: async (ruleId: string) => (await query(`SELECT id, sheet_id FROM automation_rules WHERE id = $1`, [ruleId])).rows[0] ?? null,
    } as unknown as AutomationService)

    app = express()
    app.use((req, _res, next) => {
      Object.assign(req, { user: caller })
      next()
    })
    app.use('/api/multitable', univerMetaRouter())
  })

  afterAll(async () => {
    setAutomationServiceInstance(null)
    await query(`DELETE FROM dingtalk_group_destinations WHERE id = ANY($1::text[])`, [Object.values(DEST)])
    await query(`DELETE FROM automation_rules WHERE id = ANY($1::text[])`, [[MIXED_RULE, LOCAL_RULE]])
    await query(`DELETE FROM meta_sheets WHERE id = $1`, [SHEET])
    await query(`DELETE FROM user_orgs WHERE user_id = ANY($1::text[])`, [Object.values(USERS)])
    await query(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.values(USERS)])
  })

  it.each([
    ['an active member', automationUser(USERS.memberA), ['a2', 'a1', 'sheet1', 'private1']],
    ['an active member of the other organization', automationUser(USERS.memberB), ['b1', 'sheet1', 'private1']],
    ['a platform administrator who is an active member', administrator(USERS.adminMember), ['a2', 'a1', 'sheet1', 'private1']],
  ])('%s sees the sends to groups of the own organization, and every sheet-level and private one', async (_who, as, expected) => {
    expect(keys(await history(as))).toEqual(expected)
  })

  it.each([
    ['no membership', automationUser(USERS.noMembership)],
    ['an inactive membership', automationUser(USERS.inactiveMembership)],
    ['an active membership on a deactivated account', automationUser(USERS.deactivatedAccount)],
    ['the administrator role and no membership', administrator(USERS.adminNoMembership)],
    ['no user id', administrator()],
  ])('a caller with %s sees only sheet-level and private sends', async (_who, as) => {
    const rows = await history(as)
    expect(keys(rows)).toEqual(['sheet1', 'private1'])
    expect(rows.map((row) => [row.destinationId, row.destinationName, row.content])).toEqual([
      [DEST.sheet, `${DEST.sheet} name`, 'content sheet1'],
      [DEST.private, `${DEST.private} name`, 'content private1'],
    ])
  })

  it('the limit counts only the rows the caller may see', async () => {
    expect(keys(await history(automationUser(USERS.memberA), MIXED_RULE, 2))).toEqual(['a2', 'a1'])
    expect(keys(await history(automationUser(USERS.memberB), MIXED_RULE, 2))).toEqual(['b1', 'sheet1'])
    expect(keys(await history(automationUser(USERS.noMembership), MIXED_RULE, 2))).toEqual(['sheet1', 'private1'])
  })

  it('a rule that sends only to sheet-level and private groups is listed the same for every caller', async () => {
    for (const as of [automationUser(USERS.memberA), automationUser(USERS.noMembership), administrator(USERS.adminNoMembership), administrator()]) {
      expect(keys(await history(as, LOCAL_RULE))).toEqual(['local-sheet', 'local-private'])
    }
  })
})
