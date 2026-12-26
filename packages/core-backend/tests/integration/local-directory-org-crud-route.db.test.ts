import { randomUUID } from 'crypto'
import express from 'express'
import supertest from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { query, transaction } from '../../src/db/pg'
import { globalVouchExists, orgVouchExists } from '../../src/directory/departure-vouching'
import { activeMembers } from '../../src/employee-directory/members'
import { listLocalProfileDepartments } from '../../src/directory/local-member-profile'
import { phoneRelations } from '../../src/employee-directory/phone-relations'
import { applyDirectoryDeprovisionCandidate } from '../../src/directory/deprovision-ledger'
import { restoreDeprovisionEvent } from '../../src/directory/deprovision-evidence-api'
import { readOrgMembershipHistory } from '../../src/directory/org-membership-history'
import {
  ADD_LOCAL_MEMBERSHIP_FIELD_TYPES,
  ADD_LOCAL_MEMBERSHIP_FIELDS,
  CREATE_LOCAL_ACCOUNT_FIELD_TYPES,
  CREATE_LOCAL_ACCOUNT_FIELDS,
  CREATE_LOCAL_DEPARTMENT_FIELD_TYPES,
  CREATE_LOCAL_DEPARTMENT_FIELDS,
  UPDATE_LOCAL_ACCOUNT_FIELD_TYPES,
  UPDATE_LOCAL_ACCOUNT_FIELDS,
  UPDATE_LOCAL_DEPARTMENT_FIELD_TYPES,
  UPDATE_LOCAL_DEPARTMENT_FIELDS,
  UPDATE_LOCAL_MEMBERSHIP_FIELD_TYPES,
  UPDATE_LOCAL_MEMBERSHIP_FIELDS,
} from '../../src/directory/local-directory-org-request-schema'
import { adminDirectoryLocalRouter } from '../../src/routes/admin-directory-local'
import { usePinnedServer } from '../utils/pinned-server'

/**
 * Canonical Org MVP — B2 (local departments/accounts/memberships CRUD), HTTP route layer, real
 * DB. Pairs with `local-directory-org-crud.db.test.ts` (service layer) the same way
 * `attendance-notification-redelivery-route.db.test.ts` pairs with
 * `attendance-notification-redelivery.db.test.ts` — the service file proves persistence
 * semantics; THIS file proves the actual HTTP write surface: platform-admin gating, per-mutation
 * audit rows, and — the owner hard requirement this line exists for — that `org_id`/`corp_id`
 * (and their camelCase spellings) smuggled into a request body are REJECTED (400), not silently
 * dropped, on every mutating B2 endpoint. Org identity is resolved server-side
 * (`resolveLocalDirectoryOrgId` in admin-directory-local.ts) to `'default'` — the same effective
 * single-tenant org every other directory admin route reaches too (by omitting `orgId` and
 * letting directory-sync.ts's services default it); there is no per-request org/tenant context in
 * this codebase for directory routes to read yet, so every request below shares that one org's
 * local integration. Fixtures are cleaned up by their own returned ids in `afterEach` (never by
 * deleting the shared integration row, which other B2 test runs may still be using).
 *
 * `req.user` is set by a trivial pass-through auth middleware (`role: 'admin'` satisfies
 * `hasLegacyAdminClaim` directly, the same shortcut `attendance-notification-redelivery-
 * route.db.test.ts` uses) — no RBAC fixture rows are needed for the admin-path tests. The
 * non-admin test below deliberately does NOT set that claim, so it exercises the real
 * `isRbacAdmin` query against Postgres.
 *
 * DATABASE_URL-gated (describeIfDatabase): excluded from the no-DB vitest job so it cannot
 * skip-green, and wired as a WHOLE FILE into the `Run approval real-DB integration` step in
 * plugin-tests.yml.
 */
const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

const STAMP = Date.now()
const pinned = usePinnedServer()

function request(app: express.Express) {
  pinned.setApp(app)
  return supertest(pinned.url())
}

function fixtureName(tag: string): string {
  return `b2-route-${STAMP}-${tag}-${randomUUID().slice(0, 8)}`
}

const adminApp = express()
adminApp.use(express.json())
adminApp.use((req, _res, next) => {
  ;(req as express.Request & { user?: unknown }).user = { id: `b2-route-admin-${STAMP}`, role: 'admin' }
  next()
})
adminApp.use('/api/admin/directory/local', adminDirectoryLocalRouter())

const nonAdminApp = express()
nonAdminApp.use(express.json())
nonAdminApp.use((req, _res, next) => {
  ;(req as express.Request & { user?: unknown }).user = { id: `b2-route-nonadmin-${STAMP}` }
  next()
})
nonAdminApp.use('/api/admin/directory/local', adminDirectoryLocalRouter())

async function seedUser(): Promise<string> {
  const id = `b2-route-user-${STAMP}-${randomUUID().slice(0, 8)}`
  await query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'x')`, [id, `${id}@example.test`, 'Route Test User'])
  return id
}

describeIfDatabase('Canonical Org MVP — B2 local departments/accounts/memberships CRUD (real DB, HTTP route layer)', () => {
  const createdDepartmentIds: string[] = []
  const createdAccountIds: string[] = []
  const createdUserIds: string[] = []

  afterEach(async () => {
    const depts = createdDepartmentIds.splice(0)
    for (const id of depts) await query(`DELETE FROM directory_departments WHERE id = $1`, [id])
    const accounts = createdAccountIds.splice(0)
    for (const id of accounts) await query(`DELETE FROM directory_accounts WHERE id = $1`, [id]) // cascades links + memberships
    const users = createdUserIds.splice(0)
    for (const id of users) await query(`DELETE FROM users WHERE id = $1`, [id])
  })

  it('sentinel: DATABASE_URL is set (DB-backed lane must not silently skip)', () => {
    expect(process.env.DATABASE_URL).toBeTruthy()
  })

  it('creates a department over real HTTP, persists it, and writes one audit row', async () => {
    const deptName = fixtureName('create-dept')
    const res = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: deptName })

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.data.department.name).toBe(deptName)
    expect(res.body.data.department.isActive).toBe(true)
    createdDepartmentIds.push(res.body.data.department.id)

    const row = await query<{ name: string; is_active: boolean }>(`SELECT name, is_active FROM directory_departments WHERE id = $1`, [
      res.body.data.department.id,
    ])
    expect(row.rows).toEqual([{ name: deptName, is_active: true }])

    const audit = await query(`SELECT 1 FROM audit_logs WHERE action = 'directory.local_department.create' AND resource_id = $1`, [
      res.body.data.department.id,
    ])
    expect(audit.rows.length).toBe(1)
  })

  it('rejects a create-department request smuggling org_id/corp_id (400, no row written, no audit row)', async () => {
    const deptName = fixtureName('smuggle-dept-snake')
    const res = await request(adminApp)
      .post('/api/admin/directory/local/departments')
      .send({ name: deptName, org_id: 'attacker-org', corp_id: 'evil-corp' })

    expect(res.status).toBe(400)
    expect(res.body).toEqual({
      ok: false,
      error: {
        code: 'DIRECTORY_LOCAL_UNKNOWN_FIELDS',
        message: 'Request body contains fields not accepted by this endpoint',
        details: undefined,
      },
    })

    const rows = await query(`SELECT 1 FROM directory_departments WHERE name = $1`, [deptName])
    expect(rows.rows.length).toBe(0)
  })

  it('rejects a create-department request smuggling the camelCase orgId/corpId spelling too', async () => {
    const deptName = fixtureName('smuggle-dept-camel')
    const res = await request(adminApp)
      .post('/api/admin/directory/local/departments')
      .send({ name: deptName, orgId: 'attacker-org', corpId: 'evil-corp' })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_UNKNOWN_FIELDS')

    const rows = await query(`SELECT 1 FROM directory_departments WHERE name = $1`, [deptName])
    expect(rows.rows.length).toBe(0)
  })

  it('rejects an update-department request smuggling org_id (the target row is left unchanged)', async () => {
    const created = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('update-target') })
    expect(created.status).toBe(200)
    createdDepartmentIds.push(created.body.data.department.id)
    const originalName = created.body.data.department.name

    const res = await request(adminApp)
      .patch(`/api/admin/directory/local/departments/${created.body.data.department.id}`)
      .send({ name: 'should-not-apply', org_id: 'attacker-org' })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_UNKNOWN_FIELDS')

    const row = await query<{ name: string }>(`SELECT name FROM directory_departments WHERE id = $1`, [created.body.data.department.id])
    expect(row.rows[0].name).toBe(originalName)
  })

  // ---- Department field TYPE validation (owner P2 on #4317: allowlist checked NAMES only, not
  // TYPES — a wrong-typed value fell through `typeof x === 'string' ? x : null`-shaped extraction
  // and silently coerced to the destructive `null` ("clear") signal). ---------------------------

  it('rejects a PATCH department parentDepartmentId given as a number — 400, parent left unchanged (owner-reported case, verbatim)', async () => {
    const parent = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('parent-num-case') })
    expect(parent.status).toBe(200)
    createdDepartmentIds.push(parent.body.data.department.id)
    const child = await request(adminApp)
      .post('/api/admin/directory/local/departments')
      .send({ name: fixtureName('child-num-case'), parentDepartmentId: parent.body.data.department.id })
    expect(child.status).toBe(200)
    createdDepartmentIds.push(child.body.data.department.id)
    expect(child.body.data.department.parentDepartmentId).toBe(parent.body.data.department.id)

    const res = await request(adminApp)
      .patch(`/api/admin/directory/local/departments/${child.body.data.department.id}`)
      .send({ parentDepartmentId: 123 })

    expect(res.status).toBe(400)
    expect(res.body).toEqual({
      ok: false,
      error: { code: 'DIRECTORY_LOCAL_INVALID_INPUT', message: 'parentDepartmentId must be a string or null', details: undefined },
    })

    const row = await query<{ external_parent_department_id: string | null }>(
      `SELECT external_parent_department_id FROM directory_departments WHERE id = $1`,
      [child.body.data.department.id],
    )
    expect(row.rows[0].external_parent_department_id).toBe(parent.body.data.department.externalDepartmentId)
  })

  it.each([
    { name: 'parentDepartmentId as an array', field: 'parentDepartmentId', badValue: [], expectedMessage: 'parentDepartmentId must be a string or null' },
    { name: 'parentDepartmentId as a boolean', field: 'parentDepartmentId', badValue: true, expectedMessage: 'parentDepartmentId must be a string or null' },
    { name: 'name as a number', field: 'name', badValue: 42, expectedMessage: 'name must be a string' },
    { name: 'name as explicit null (not nullable-by-design)', field: 'name', badValue: null, expectedMessage: 'name must be a string' },
    { name: 'orderIndex as a numeric string', field: 'orderIndex', badValue: '5', expectedMessage: 'orderIndex must be an integer within the int4 range' },
    { name: 'orderIndex as a float', field: 'orderIndex', badValue: 3.7, expectedMessage: 'orderIndex must be an integer within the int4 range' },
    // int4 bound (gate NIT-1): an integer beyond the column range used to pass Number.isInteger
    // and blow up as a 500 at INSERT time; the type gate now bounds it to int4 => 400, no write.
    { name: 'orderIndex beyond int4 range', field: 'orderIndex', badValue: 3_000_000_000, expectedMessage: 'orderIndex must be an integer within the int4 range' },
  ])('rejects a PATCH department with $name — 400, department left byte-identical', async ({ field, badValue, expectedMessage }) => {
    const created = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName(`dept-type-${field}`) })
    expect(created.status).toBe(200)
    const id = created.body.data.department.id as string
    createdDepartmentIds.push(id)

    const before = await query<{ name: string; order_index: number; external_parent_department_id: string | null }>(
      `SELECT name, order_index, external_parent_department_id FROM directory_departments WHERE id = $1`,
      [id],
    )

    const res = await request(adminApp).patch(`/api/admin/directory/local/departments/${id}`).send({ [field]: badValue })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
    expect(res.body.error.message).toBe(expectedMessage)

    const after = await query<{ name: string; order_index: number; external_parent_department_id: string | null }>(
      `SELECT name, order_index, external_parent_department_id FROM directory_departments WHERE id = $1`,
      [id],
    )
    expect(after.rows[0]).toEqual(before.rows[0])
  })

  it.each([
    { name: 'name as a number', field: 'name', badValue: 42, expectedMessage: 'name must be a string' },
    { name: 'parentDepartmentId as a number', field: 'parentDepartmentId', badValue: 123, expectedMessage: 'parentDepartmentId must be a string or null' },
    { name: 'orderIndex as a numeric string', field: 'orderIndex', badValue: '5', expectedMessage: 'orderIndex must be an integer within the int4 range' },
    { name: 'orderIndex as a float', field: 'orderIndex', badValue: 1.5, expectedMessage: 'orderIndex must be an integer within the int4 range' },
  ])('rejects a create-department request with $name — 400, no row written', async ({ field, badValue, expectedMessage }) => {
    const deptName = fixtureName('create-type-bad')
    const body: Record<string, unknown> = field === 'name' ? { [field]: badValue } : { name: deptName, [field]: badValue }

    const before = await query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM directory_departments`)

    const res = await request(adminApp).post('/api/admin/directory/local/departments').send(body)

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
    expect(res.body.error.message).toBe(expectedMessage)

    const after = await query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM directory_departments`)
    expect(after.rows[0].count).toBe(before.rows[0].count)

    if (field !== 'name') {
      const rows = await query(`SELECT 1 FROM directory_departments WHERE name = $1`, [deptName])
      expect(rows.rows.length).toBe(0)
    }
  })

  it('PATCH department parentDepartmentId: null clears the parent (nullable-by-design, positive control)', async () => {
    const parent = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('parent-null-clear') })
    expect(parent.status).toBe(200)
    createdDepartmentIds.push(parent.body.data.department.id)
    const child = await request(adminApp)
      .post('/api/admin/directory/local/departments')
      .send({ name: fixtureName('child-null-clear'), parentDepartmentId: parent.body.data.department.id })
    expect(child.status).toBe(200)
    createdDepartmentIds.push(child.body.data.department.id)
    expect(child.body.data.department.parentDepartmentId).toBe(parent.body.data.department.id)

    const res = await request(adminApp)
      .patch(`/api/admin/directory/local/departments/${child.body.data.department.id}`)
      .send({ parentDepartmentId: null })

    expect(res.status).toBe(200)
    expect(res.body.data.department.parentDepartmentId).toBeNull()

    const row = await query<{ external_parent_department_id: string | null }>(
      `SELECT external_parent_department_id FROM directory_departments WHERE id = $1`,
      [child.body.data.department.id],
    )
    expect(row.rows[0].external_parent_department_id).toBeNull()
  })

  it('rejects a PATCH department with one valid field and one wrong-typed field — 400, NEITHER field is applied (no partial write)', async () => {
    const created = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('no-partial-write-dept') })
    expect(created.status).toBe(200)
    const id = created.body.data.department.id as string
    createdDepartmentIds.push(id)
    const originalName = created.body.data.department.name as string

    const res = await request(adminApp)
      .patch(`/api/admin/directory/local/departments/${id}`)
      .send({ name: 'should-not-apply-either', parentDepartmentId: 123 })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')

    const row = await query<{ name: string; external_parent_department_id: string | null }>(
      `SELECT name, external_parent_department_id FROM directory_departments WHERE id = $1`,
      [id],
    )
    // The valid `name` change was NOT partially applied even though it appeared before the
    // wrong-typed `parentDepartmentId` in the same request body — the type gate rejects the
    // WHOLE request before either field is read into the update input.
    expect(row.rows[0]).toEqual({ name: originalName, external_parent_department_id: null })
  })

  it('rejects a create-account request smuggling corp_id (400, no row written)', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)

    const res = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid, corp_id: 'evil-corp' })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_UNKNOWN_FIELDS')

    const rows = await query(`SELECT 1 FROM directory_accounts WHERE external_user_id = $1`, [uid])
    expect(rows.rows.length).toBe(0)
  })

  it('creates an account over real HTTP, links it to the platform user, and writes one audit row', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)

    const res = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })

    expect(res.status).toBe(200)
    expect(res.body.data.account.localUserId).toBe(uid)
    expect(res.body.data.account.isActive).toBe(true)
    createdAccountIds.push(res.body.data.account.id)

    const audit = await query(`SELECT 1 FROM audit_logs WHERE action = 'directory.local_account.create' AND resource_id = $1`, [
      res.body.data.account.id,
    ])
    expect(audit.rows.length).toBe(1)
  })

  // ---- Account field TYPE validation (owner P2 on #4317, same class of bug as departments above:
  // email/mobile/title given a non-string, non-null value silently coerced to `null` and CLEARED
  // the stored value). ------------------------------------------------------------------------

  it('rejects a PATCH account email given as an object — 400, account left unchanged (owner-reported case, verbatim)', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const created = await request(adminApp)
      .post('/api/admin/directory/local/accounts')
      .send({ localUserId: uid, email: 'keep@example.test', mobile: '10000000000', title: 'Keep Title' })
    expect(created.status).toBe(200)
    const id = created.body.data.account.id as string
    createdAccountIds.push(id)

    const res = await request(adminApp).patch(`/api/admin/directory/local/accounts/${id}`).send({ email: {} })

    expect(res.status).toBe(400)
    expect(res.body).toEqual({
      ok: false,
      error: { code: 'DIRECTORY_LOCAL_INVALID_INPUT', message: 'email must be a string or null', details: undefined },
    })

    const row = await query<{ email: string | null; mobile: string | null; title: string | null }>(
      `SELECT email, mobile, title FROM directory_accounts WHERE id = $1`,
      [id],
    )
    expect(row.rows[0]).toEqual({ email: 'keep@example.test', mobile: '10000000000', title: 'Keep Title' })
  })

  it('rejects a PATCH account title given as an array — 400, account left unchanged (owner-reported case, verbatim)', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const created = await request(adminApp)
      .post('/api/admin/directory/local/accounts')
      .send({ localUserId: uid, email: 'keep2@example.test', mobile: '20000000000', title: 'Keep Title 2' })
    expect(created.status).toBe(200)
    const id = created.body.data.account.id as string
    createdAccountIds.push(id)

    const res = await request(adminApp).patch(`/api/admin/directory/local/accounts/${id}`).send({ title: [] })

    expect(res.status).toBe(400)
    expect(res.body).toEqual({
      ok: false,
      error: { code: 'DIRECTORY_LOCAL_INVALID_INPUT', message: 'title must be a string or null', details: undefined },
    })

    const row = await query<{ email: string | null; mobile: string | null; title: string | null }>(
      `SELECT email, mobile, title FROM directory_accounts WHERE id = $1`,
      [id],
    )
    expect(row.rows[0]).toEqual({ email: 'keep2@example.test', mobile: '20000000000', title: 'Keep Title 2' })
  })

  it.each([
    { name: 'mobile as a number', field: 'mobile', badValue: 42, expectedMessage: 'mobile must be a string or null' },
    { name: 'name as a number', field: 'name', badValue: 42, expectedMessage: 'name must be a string' },
    { name: 'name as explicit null (not nullable-by-design)', field: 'name', badValue: null, expectedMessage: 'name must be a string' },
  ])('rejects a PATCH account with $name — 400, account left unchanged', async ({ field, badValue, expectedMessage }) => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const created = await request(adminApp)
      .post('/api/admin/directory/local/accounts')
      .send({ localUserId: uid, email: 'stable@example.test', mobile: '30000000000', title: 'Stable Title' })
    const id = created.body.data.account.id as string
    createdAccountIds.push(id)

    const before = await query<{ name: string; email: string | null; mobile: string | null; title: string | null }>(
      `SELECT name, email, mobile, title FROM directory_accounts WHERE id = $1`,
      [id],
    )

    const res = await request(adminApp).patch(`/api/admin/directory/local/accounts/${id}`).send({ [field]: badValue })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
    expect(res.body.error.message).toBe(expectedMessage)

    const after = await query<{ name: string; email: string | null; mobile: string | null; title: string | null }>(
      `SELECT name, email, mobile, title FROM directory_accounts WHERE id = $1`,
      [id],
    )
    expect(after.rows[0]).toEqual(before.rows[0])
  })

  it.each([
    { name: 'localUserId as a number', field: 'localUserId', badValue: 42, expectedMessage: 'localUserId must be a string' },
    { name: 'name as a number', field: 'name', badValue: 42, expectedMessage: 'name must be a string' },
    { name: 'email as an object', field: 'email', badValue: {}, expectedMessage: 'email must be a string or null' },
    { name: 'title as an array', field: 'title', badValue: [], expectedMessage: 'title must be a string or null' },
  ])('rejects a create-account request with $name — 400, no row written', async ({ field, badValue, expectedMessage }) => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const body: Record<string, unknown> = field === 'localUserId' ? { localUserId: badValue } : { localUserId: uid, [field]: badValue }

    const before = await query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM directory_accounts`)

    const res = await request(adminApp).post('/api/admin/directory/local/accounts').send(body)

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
    expect(res.body.error.message).toBe(expectedMessage)

    const after = await query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM directory_accounts`)
    expect(after.rows[0].count).toBe(before.rows[0].count)

    if (field !== 'localUserId') {
      const rows = await query(`SELECT 1 FROM directory_accounts WHERE external_user_id = $1`, [uid])
      expect(rows.rows.length).toBe(0)
    }
  })

  it('PATCH account email/mobile/title: null clears all three (nullable-by-design, positive control)', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const created = await request(adminApp)
      .post('/api/admin/directory/local/accounts')
      .send({ localUserId: uid, email: 'clear-me@example.test', mobile: '999', title: 'Clear Me' })
    expect(created.status).toBe(200)
    const id = created.body.data.account.id as string
    createdAccountIds.push(id)

    const res = await request(adminApp).patch(`/api/admin/directory/local/accounts/${id}`).send({ email: null, mobile: null, title: null })

    expect(res.status).toBe(200)
    expect(res.body.data.account.email).toBeNull()
    expect(res.body.data.account.mobile).toBeNull()
    expect(res.body.data.account.title).toBeNull()

    const row = await query<{ email: string | null; mobile: string | null; title: string | null }>(
      `SELECT email, mobile, title FROM directory_accounts WHERE id = $1`,
      [id],
    )
    expect(row.rows[0]).toEqual({ email: null, mobile: null, title: null })
  })

  it('rejects a PATCH account with one valid field and one wrong-typed field — 400, NEITHER field is applied (no partial write)', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const created = await request(adminApp)
      .post('/api/admin/directory/local/accounts')
      .send({ localUserId: uid, email: 'no-partial@example.test', mobile: '40000000000', title: 'No Partial' })
    expect(created.status).toBe(200)
    const id = created.body.data.account.id as string
    createdAccountIds.push(id)

    const res = await request(adminApp)
      .patch(`/api/admin/directory/local/accounts/${id}`)
      .send({ mobile: '50000000000', title: [] })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')

    const row = await query<{ email: string | null; mobile: string | null; title: string | null }>(
      `SELECT email, mobile, title FROM directory_accounts WHERE id = $1`,
      [id],
    )
    // The valid `mobile` change was NOT partially applied even though it appeared before the
    // wrong-typed `title` in the same request body.
    expect(row.rows[0]).toEqual({ email: 'no-partial@example.test', mobile: '40000000000', title: 'No Partial' })
  })

  it('adds and switches a membership over real HTTP; rejects a primary-switch body smuggling org_id/corp_id', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const acctRes = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })
    expect(acctRes.status).toBe(200)
    createdAccountIds.push(acctRes.body.data.account.id)
    const deptRes = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('member-dept') })
    expect(deptRes.status).toBe(200)
    createdDepartmentIds.push(deptRes.body.data.department.id)

    const accountId = acctRes.body.data.account.id as string
    const departmentId = deptRes.body.data.department.id as string
    const membershipId = `${accountId}:${departmentId}`

    const addRes = await request(adminApp).post('/api/admin/directory/local/memberships').send({ accountId, departmentId })
    expect(addRes.status).toBe(200)
    expect(addRes.body.data.membership).toEqual({ id: membershipId, accountId, departmentId, isPrimary: false, createdAt: addRes.body.data.membership.createdAt })

    const smuggled = await request(adminApp)
      .patch(`/api/admin/directory/local/memberships/${membershipId}`)
      .send({ isPrimary: true, org_id: 'attacker-org', corp_id: 'evil-corp' })
    expect(smuggled.status).toBe(400)
    expect(smuggled.body.error.code).toBe('DIRECTORY_LOCAL_UNKNOWN_FIELDS')

    const stillNotPrimary = await query<{ is_primary: boolean }>(
      `SELECT is_primary FROM directory_account_departments WHERE directory_account_id = $1 AND directory_department_id = $2`,
      [accountId, departmentId],
    )
    expect(stillNotPrimary.rows[0].is_primary).toBe(false)

    const switchRes = await request(adminApp).patch(`/api/admin/directory/local/memberships/${membershipId}`).send({ isPrimary: true })
    expect(switchRes.status).toBe(200)
    expect(switchRes.body.data.membership.isPrimary).toBe(true)

    const row = await query<{ is_primary: boolean }>(
      `SELECT is_primary FROM directory_account_departments WHERE directory_account_id = $1 AND directory_department_id = $2`,
      [accountId, departmentId],
    )
    expect(row.rows[0].is_primary).toBe(true)

    const audit = await query(`SELECT 1 FROM audit_logs WHERE action = 'directory.local_membership.switch_primary' AND resource_id = $1`, [
      membershipId,
    ])
    expect(audit.rows.length).toBe(1)
  })

  it('rejects a primary-switch body that omits isPrimary:true, even with no smuggled fields (narrow-endpoint contract)', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const acctRes = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })
    createdAccountIds.push(acctRes.body.data.account.id)
    const deptRes = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('member-dept-narrow') })
    createdDepartmentIds.push(deptRes.body.data.department.id)

    const accountId = acctRes.body.data.account.id as string
    const departmentId = deptRes.body.data.department.id as string
    await request(adminApp).post('/api/admin/directory/local/memberships').send({ accountId, departmentId })

    const res = await request(adminApp)
      .patch(`/api/admin/directory/local/memberships/${accountId}:${departmentId}`)
      .send({ isPrimary: false })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
  })

  // ---- Membership field TYPE validation (owner P2 on #4317, same allowlist-checks-names-only
  // gap; accountId/departmentId already 400'd via the required-field check before this fix, but
  // now get the same explicit type gate as every other endpoint for consistency). ---------------

  it.each([
    { name: 'accountId as a number', field: 'accountId', expectedMessage: 'accountId must be a string' },
    { name: 'departmentId as a number', field: 'departmentId', expectedMessage: 'departmentId must be a string' },
  ])('rejects an add-membership request with $name — 400, no row written', async ({ field, expectedMessage }) => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const acctRes = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })
    createdAccountIds.push(acctRes.body.data.account.id)
    const deptRes = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('member-type-dept') })
    createdDepartmentIds.push(deptRes.body.data.department.id)

    const accountId = acctRes.body.data.account.id as string
    const departmentId = deptRes.body.data.department.id as string
    const body: Record<string, unknown> = { accountId, departmentId, [field]: 42 }

    const res = await request(adminApp).post('/api/admin/directory/local/memberships').send(body)

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
    expect(res.body.error.message).toBe(expectedMessage)

    const rows = await query(
      `SELECT 1 FROM directory_account_departments WHERE directory_account_id = $1 AND directory_department_id = $2`,
      [accountId, departmentId],
    )
    expect(rows.rows.length).toBe(0)
  })

  it('rejects a primary-switch body where isPrimary is a string, not the boolean literal true — 400 (boolean-type coverage, no state change)', async () => {
    const uid = await seedUser()
    createdUserIds.push(uid)
    const acctRes = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })
    createdAccountIds.push(acctRes.body.data.account.id)
    const deptRes = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('member-bool-dept') })
    createdDepartmentIds.push(deptRes.body.data.department.id)
    const accountId = acctRes.body.data.account.id as string
    const departmentId = deptRes.body.data.department.id as string
    await request(adminApp).post('/api/admin/directory/local/memberships').send({ accountId, departmentId })

    const res = await request(adminApp)
      .patch(`/api/admin/directory/local/memberships/${accountId}:${departmentId}`)
      .send({ isPrimary: 'true' })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')

    const row = await query<{ is_primary: boolean }>(
      `SELECT is_primary FROM directory_account_departments WHERE directory_account_id = $1 AND directory_department_id = $2`,
      [accountId, departmentId],
    )
    expect(row.rows[0].is_primary).toBe(false)
  })

  it('rejects requests from an authenticated non-admin user (403, no row written)', async () => {
    const deptName = fixtureName('forbidden-dept')
    const res = await request(nonAdminApp).post('/api/admin/directory/local/departments').send({ name: deptName })

    expect(res.status).toBe(403)

    const rows = await query(`SELECT 1 FROM directory_departments WHERE name = $1`, [deptName])
    expect(rows.rows.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------------------------
// Allowlist ↔ type-spec drift guard (gate NIT-2): the *_FIELDS name allowlists and the
// *_FIELD_TYPES specs are hand-maintained in parallel. A field added to an allowlist WITHOUT a
// matching type spec would pass the type gate unchecked — the exact coercion bug class this PR
// closes. Set-equality per endpoint makes that drift impossible to land silently.
// UPDATE_LOCAL_MEMBERSHIP (B3 #4215 §5.4) now DOES carry a *_FIELD_TYPES pair: `isManager` accepts
// both true/false and so needs a real boolean type gate, and `isPrimary` gets a boolean spec too so
// the pair stays set-equal here (its stricter literal `!== true` check still runs in the route on
// top of the type gate).
// ---------------------------------------------------------------------------------------------

describe('allowlist ↔ type-spec parity (drift guard)', () => {
  const PAIRS: Array<[string, readonly string[], readonly { field: string }[]]> = [
    ['CREATE_LOCAL_DEPARTMENT', CREATE_LOCAL_DEPARTMENT_FIELDS, CREATE_LOCAL_DEPARTMENT_FIELD_TYPES],
    ['UPDATE_LOCAL_DEPARTMENT', UPDATE_LOCAL_DEPARTMENT_FIELDS, UPDATE_LOCAL_DEPARTMENT_FIELD_TYPES],
    ['CREATE_LOCAL_ACCOUNT', CREATE_LOCAL_ACCOUNT_FIELDS, CREATE_LOCAL_ACCOUNT_FIELD_TYPES],
    ['UPDATE_LOCAL_ACCOUNT', UPDATE_LOCAL_ACCOUNT_FIELDS, UPDATE_LOCAL_ACCOUNT_FIELD_TYPES],
    ['ADD_LOCAL_MEMBERSHIP', ADD_LOCAL_MEMBERSHIP_FIELDS, ADD_LOCAL_MEMBERSHIP_FIELD_TYPES],
    ['UPDATE_LOCAL_MEMBERSHIP', UPDATE_LOCAL_MEMBERSHIP_FIELDS, UPDATE_LOCAL_MEMBERSHIP_FIELD_TYPES],
  ]

  for (const [label, fields, specs] of PAIRS) {
    it(`${label}: every allowed field has exactly one type spec`, () => {
      const allow = [...fields].sort()
      const typed = specs.map((s) => s.field).sort()
      expect(typed).toEqual(allow)
    })
  }
})

// -------------------------------------------------------------------------------------------
// PB4-1 (owner ticket: membership input validation + primary-switch atomicity). Each guard gets
// a rejection leg AND a positive control so none can pass vacuously. PB4-2/3/4 land separately.
// -------------------------------------------------------------------------------------------
describeIfDatabase('PB4-1 — input validation + atomic primary switch (real DB, HTTP)', () => {
  const deptIds: string[] = []
  const accountIds: string[] = []
  const userIds: string[] = []

  afterEach(async () => {
    for (const id of deptIds.splice(0)) await query(`DELETE FROM directory_departments WHERE id = $1`, [id])
    for (const id of accountIds.splice(0)) await query(`DELETE FROM directory_accounts WHERE id = $1`, [id])
    for (const id of userIds.splice(0)) await query(`DELETE FROM users WHERE id = $1`, [id])
  })

  async function mkDept(name: string, parentDepartmentId?: string): Promise<string> {
    const res = await request(adminApp)
      .post('/api/admin/directory/local/departments')
      .send(parentDepartmentId ? { name, parentDepartmentId } : { name })
    expect(res.status).toBe(200)
    deptIds.push(res.body.data.department.id)
    return res.body.data.department.id
  }

  async function mkAccount(tag: string): Promise<string> {
    const userId = await seedUser()
    userIds.push(userId)
    const res = await request(adminApp)
      .post('/api/admin/directory/local/accounts')
      .send({ localUserId: userId, name: fixtureName(tag) })
    expect(res.status).toBe(200)
    accountIds.push(res.body.data.account.id)
    return res.body.data.account.id
  }

  // ---- item 1: non-UUID :id params are a 400, never a 500 --------------------------------
  it('item 1: non-UUID membershipId ("foo:bar") is a 400, not a 500 at the ::uuid cast — and writes ZERO audit rows', async () => {
    const res = await request(adminApp).patch('/api/admin/directory/local/memberships/foo:bar').send({ isPrimary: true })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
    // Scoped to THIS request's would-be resource (parallel-safe in the shared-DB run — a global
    // action-prefix count races other tests' writes): a rejected request emits nothing.
    const audit = await query(`SELECT 1 FROM audit_logs WHERE resource_id = 'foo:bar'`)
    expect(audit.rows.length).toBe(0)
  })

  it('item 1: non-UUID departmentId / accountId route params are a 400, not a 500 (zero audit rows)', async () => {
    const dept = await request(adminApp).patch('/api/admin/directory/local/departments/not-a-uuid').send({ name: 'x' })
    expect(dept.status).toBe(400)
    expect(dept.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')

    const arch = await request(adminApp).post('/api/admin/directory/local/departments/not-a-uuid/archive').send({})
    expect(arch.status).toBe(400)

    const acct = await request(adminApp).patch('/api/admin/directory/local/accounts/also-not-a-uuid').send({ name: 'x' })
    expect(acct.status).toBe(400)

    const acctArch = await request(adminApp).post('/api/admin/directory/local/accounts/also-not-a-uuid/archive').send({})
    expect(acctArch.status).toBe(400)

    // The invalid tokens can never be a real audit resource_id (which is always a uuid or uuid:uuid).
    const audit = await query(`SELECT 1 FROM audit_logs WHERE resource_id IN ('not-a-uuid', 'also-not-a-uuid')`)
    expect(audit.rows.length).toBe(0)
  })






  // ---- item 5: single-UPDATE primary switch cannot demote-then-miss ------------------------
  it('item 5: a primary switch to a NONEXISTENT membership is a 404 AND leaves the existing primary undemoted', async () => {
    const acct = await mkAccount('no-demote')
    const d1 = await mkDept(fixtureName('no-demote-d1'))
    const d2 = await mkDept(fixtureName('no-demote-d2'))
    await request(adminApp).post('/api/admin/directory/local/memberships').send({ accountId: acct, departmentId: d1 })
    const mkPrimary = await request(adminApp).patch(`/api/admin/directory/local/memberships/${acct}:${d1}`).send({ isPrimary: true })
    expect(mkPrimary.status).toBe(200)

    // d2 exists as a department but the (acct, d2) MEMBERSHIP does not — the old two-step shape
    // would have demoted d1 before discovering that; the single atomic UPDATE's EXISTS guard
    // makes the whole statement update zero rows instead.
    const missing = await request(adminApp).patch(`/api/admin/directory/local/memberships/${acct}:${d2}`).send({ isPrimary: true })
    expect(missing.status).toBe(404)

    const still = await query<{ is_primary: boolean }>(
      `SELECT is_primary FROM directory_account_departments WHERE directory_account_id = $1 AND directory_department_id = $2`,
      [acct, d1],
    )
    expect(still.rows).toEqual([{ is_primary: true }])
  })
})

// PB4-1, body-carried surface (gate P3-1 of the earlier bundled review): non-UUID ids arriving
// in REQUEST BODIES also used to reach uuid-column casts as 500s.
describeIfDatabase('PB4-1 — body-carried id fields are 400 on non-UUID', () => {
  const deptIds: string[] = []
  afterEach(async () => {
    for (const id of deptIds.splice(0)) await query(`DELETE FROM directory_departments WHERE id = $1`, [id])
  })

  it('POST /memberships with non-UUID body ids is a 400, not a 500 — and writes ZERO audit rows', async () => {
    const res = await request(adminApp)
      .post('/api/admin/directory/local/memberships')
      .send({ accountId: 'not-a-uuid', departmentId: 'also-not-a-uuid' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
    const audit = await query(`SELECT 1 FROM audit_logs WHERE resource_id IN ('not-a-uuid', 'also-not-a-uuid', 'not-a-uuid:also-not-a-uuid')`)
    expect(audit.rows.length).toBe(0)
  })

  it('POST and PATCH /departments with a non-UUID parentDepartmentId string are 400s, not 500s', async () => {
    const create = await request(adminApp)
      .post('/api/admin/directory/local/departments')
      .send({ name: fixtureName('p31-create'), parentDepartmentId: 'not-a-uuid' })
    expect(create.status).toBe(400)

    const mk = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('p31-victim') })
    expect(mk.status).toBe(200)
    deptIds.push(mk.body.data.department.id)
    const patch = await request(adminApp)
      .patch(`/api/admin/directory/local/departments/${mk.body.data.department.id}`)
      .send({ parentDepartmentId: 'not-a-uuid' })
    expect(patch.status).toBe(400)
  })
})

// PB4-2 owner round: a switch-primary whose TARGET membership is provider-MISLABELED (a
// dingtalk-provider department under the SAME local integration) must be a 404 (not a valid local
// membership to make primary), NOT a 409 — proven at the HTTP route layer, with zero audit and no
// primary bits changed. This pins the `targetRow.provider !== 'local'` predicate that the
// service-layer cross-scope test (which only varied integration) could not (deleting only the
// provider predicate leaves the service file green; this route test reddens instead).
describeIfDatabase('PB4-2 — provider-mislabeled switch TARGET is 404 at the route (real DB, HTTP)', () => {
  const deptIds: string[] = []
  const accountIds: string[] = []
  const userIds: string[] = []
  const rawDeptIds: string[] = []

  afterEach(async () => {
    for (const id of rawDeptIds.splice(0)) await query(`DELETE FROM directory_departments WHERE id = $1`, [id])
    for (const id of deptIds.splice(0)) await query(`DELETE FROM directory_departments WHERE id = $1`, [id])
    for (const id of accountIds.splice(0)) await query(`DELETE FROM directory_accounts WHERE id = $1`, [id])
    for (const id of userIds.splice(0)) await query(`DELETE FROM users WHERE id = $1`, [id])
  })

  it('PATCH primary to a dingtalk-provider target under the local integration → 404, zero switch_primary audit, primaries unchanged', async () => {
    const userId = await seedUser()
    userIds.push(userId)
    const acctRes = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: userId, name: fixtureName('mt-acct') })
    expect(acctRes.status).toBe(200)
    const accountId = acctRes.body.data.account.id as string
    accountIds.push(accountId)

    const deptRes = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('mt-local-dept') })
    expect(deptRes.status).toBe(200)
    const localDeptId = deptRes.body.data.department.id as string
    deptIds.push(localDeptId)

    // legit local membership, made primary through the real route.
    expect((await request(adminApp).post('/api/admin/directory/local/memberships').send({ accountId, departmentId: localDeptId })).status).toBe(200)
    expect((await request(adminApp).patch(`/api/admin/directory/local/memberships/${accountId}:${localDeptId}`).send({ isPrimary: true })).status).toBe(200)

    // the org's active local integration (the route resolves org 'default'), then a provider-MISLABELED
    // department under it + a raw membership — the malformed shape a provider sync could produce.
    const integ = await query<{ id: string }>(`SELECT id FROM directory_integrations WHERE org_id = 'default' AND provider = 'local' AND status = 'active'`)
    const integrationId = integ.rows[0].id
    const dtDept = await query<{ id: string }>(
      `INSERT INTO directory_departments (integration_id, provider, external_department_id, name, is_active, raw)
       VALUES ($1, 'dingtalk', $2, $3, true, '{}'::jsonb) RETURNING id`,
      [integrationId, `dingtalk:${STAMP}:mt-target`, 'Mislabeled Target'],
    )
    const dtDeptId = dtDept.rows[0].id
    rawDeptIds.push(dtDeptId)
    await query(`INSERT INTO directory_account_departments (directory_account_id, directory_department_id, is_primary) VALUES ($1, $2, false)`, [accountId, dtDeptId])

    const auditBefore = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_logs WHERE action = 'directory.local_membership.switch_primary' AND resource_id = $1`,
      [`${accountId}:${dtDeptId}`],
    )
    const res = await request(adminApp).patch(`/api/admin/directory/local/memberships/${accountId}:${dtDeptId}`).send({ isPrimary: true })
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_NOT_FOUND')

    const auditAfter = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_logs WHERE action = 'directory.local_membership.switch_primary' AND resource_id = $1`,
      [`${accountId}:${dtDeptId}`],
    )
    expect(auditAfter.rows[0]?.n).toBe(auditBefore.rows[0]?.n) // zero switch_primary audit on the rejected path

    // primary bits unchanged: the legit local dept stays primary, the mislabeled target stays non-primary.
    const primaries = await query<{ directory_department_id: string; is_primary: boolean }>(
      `SELECT directory_department_id, is_primary FROM directory_account_departments WHERE directory_account_id = $1 ORDER BY directory_department_id`,
      [accountId],
    )
    const primaryMap = new Map(primaries.rows.map((r) => [r.directory_department_id, r.is_primary]))
    expect(primaryMap.get(localDeptId)).toBe(true)
    expect(primaryMap.get(dtDeptId)).toBe(false)
  })
})

// Slice C (#6079, plan "切片 C 开工", owner 2026-10-13): POST /accounts sets
// `refuseMembershipHistory`, so a user who already has a `user_orgs` row in `default` (active or
// deactivated) or applied deprovision evidence is refused with 409
// DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY and NOTHING is written (no account, no link, the row stays
// as it was, the evidence stays applied, access_generation unchanged, no audit row); a zero-row user
// without evidence gets the full write set. The shared history read
// (directory/org-membership-history.ts) is checked against the same rows, since the member-admission
// `organizations.hasAnyRow` / `deprovisionApplied` fields run that statement.
describeIfDatabase('Slice C — local-account create refuses org-membership history (real DB, HTTP)', () => {
  const PREFIX = `b2-slicec-${STAMP}`
  const userIds: string[] = []
  const accountIds: string[] = []

  afterEach(async () => {
    const users = userIds.splice(0)
    for (const id of accountIds.splice(0)) await query(`DELETE FROM directory_accounts WHERE id = $1`, [id])
    if (users.length === 0) return
    await query(`DELETE FROM directory_deprovision_effects WHERE local_user_id = ANY($1::text[])`, [users])
    await query(`DELETE FROM directory_deprovision_events WHERE local_user_id = ANY($1::text[])`, [users])
    await query(`DELETE FROM user_external_auth_grants WHERE local_user_id = ANY($1::text[])`, [users])
    await query(`DELETE FROM user_orgs WHERE user_id = ANY($1::text[])`, [users])
    await query(`DELETE FROM directory_integrations WHERE org_id LIKE $1`, [`${PREFIX}-%`])
    await query(`DELETE FROM users WHERE id = ANY($1::text[])`, [users])
  })

  async function seedSliceCUser(tag: string): Promise<string> {
    const id = `${PREFIX}-${tag}-${randomUUID().slice(0, 8)}`
    await query(
      `INSERT INTO users (id, email, name, password_hash, is_active, activation_status)
       VALUES ($1, $2, 'Slice C User', 'x', TRUE, 'activated')`,
      [id, `${id}@example.test`],
    )
    userIds.push(id)
    return id
  }

  async function snapshot(userId: string) {
    const accounts = await query<{ id: string }>(`SELECT id FROM directory_accounts WHERE external_user_id = $1`, [userId])
    const links = await query<{ n: string }>(`SELECT count(*)::text AS n FROM directory_account_links WHERE local_user_id = $1`, [userId])
    const memberships = await query<{ org_id: string; is_active: boolean }>(
      `SELECT org_id, is_active FROM user_orgs WHERE user_id = $1 ORDER BY org_id`,
      [userId],
    )
    const generation = await query<{ g: string }>(`SELECT COALESCE(access_generation, 0)::text AS g FROM users WHERE id = $1`, [userId])
    const events = await query<{ status: string }>(
      `SELECT status FROM directory_deprovision_events WHERE local_user_id = $1 ORDER BY status`,
      [userId],
    )
    const effects = await query<{ status: string }>(
      `SELECT status FROM directory_deprovision_effects WHERE local_user_id = $1 ORDER BY status`,
      [userId],
    )
    return {
      accounts: accounts.rows.map((row) => row.id),
      links: Number(links.rows[0]?.n ?? '0'),
      memberships: memberships.rows,
      generation: Number(generation.rows[0]?.g ?? '0'),
      eventStatuses: events.rows.map((row) => row.status),
      effectStatuses: effects.rows.map((row) => row.status),
    }
  }

  async function auditCount(userId: string): Promise<number> {
    const rows = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_logs WHERE action = 'directory.local_account.create' AND action_details->>'localUserId' = $1`,
      [userId],
    )
    return Number(rows.rows[0]?.n ?? '0')
  }

  const history = (userId: string, orgId: string | null) =>
    readOrgMembershipHistory({ query: (statement, params) => query(statement, params) }, { userId, orgId })

  /**
   * Applied deprovision evidence written by the PRODUCTION writer (same seed shape as
   * directory-access-graph-mutex.db.test.ts): a DingTalk-bound user in a fixture org is deprovisioned
   * with `disable_grant_only` — the fixture-org membership is deactivated and the DingTalk grant
   * disabled, while the user itself stays ACTIVE. That is the state in which a local account would
   * otherwise pass the inactive-user check and silently supersede the evidence.
   */
  async function seedAppliedEvidence(userId: string): Promise<{ orgId: string; eventId: string }> {
    const orgId = `${PREFIX}-org-${randomUUID()}`
    const integration = await query<{ id: string }>(
      `INSERT INTO directory_integrations (name, corp_id, org_id, provider, status, default_deprovision_policy)
       VALUES ($1, $2, $3, 'dingtalk', 'active', 'disable_grant_only')
       RETURNING id::text AS id`,
      [`${PREFIX}-integration-${randomUUID()}`, `${PREFIX}-corp-${randomUUID()}`, orgId],
    )
    const integrationId = integration.rows[0].id
    const run = await query<{ id: string }>(
      `INSERT INTO directory_sync_runs (integration_id, status, triggered_by, trigger_source)
       VALUES ($1::uuid, 'success', 'test:slice-c', 'manual')
       RETURNING id::text AS id`,
      [integrationId],
    )
    await query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)`, [userId, orgId])
    await query(
      `INSERT INTO user_external_auth_grants (provider, local_user_id, enabled, granted_by, created_at, updated_at)
       VALUES ('dingtalk', $1, TRUE, 'test:slice-c', NOW(), NOW())`,
      [userId],
    )
    const externalUserId = `${PREFIX}-external-${randomUUID()}`
    const account = await query<{ id: string }>(
      `INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, union_id, open_id, external_key, name, is_active)
       SELECT integration.id, 'dingtalk', integration.corp_id, $2, $3, $4, $2, 'Slice C DingTalk', FALSE
         FROM directory_integrations integration
        WHERE integration.id = $1::uuid
       RETURNING id::text AS id`,
      [integrationId, externalUserId, `${PREFIX}-union-${randomUUID()}`, `${PREFIX}-open-${randomUUID()}`],
    )
    await query(
      `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status) VALUES ($1::uuid, $2, 'linked')`,
      [account.rows[0].id, userId],
    )
    const applied = await transaction((client) =>
      applyDirectoryDeprovisionCandidate(client, {
        localUserId: userId,
        orgId,
        integrationId,
        directoryAccountId: account.rows[0].id,
        runId: run.rows[0].id,
        triggeredBy: 'test:slice-c',
        policy: 'disable_grant_only',
        write: true,
      }),
    )
    if (!applied.eventId) throw new Error('failed to seed deprovision evidence')
    return { orgId, eventId: applied.eventId }
  }

  it.each([
    { label: 'DEACTIVATED', isActive: false },
    { label: 'ACTIVE', isActive: true },
  ])('a $label default-org row: 409 DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY and nothing is written', async ({ isActive }) => {
    const uid = await seedSliceCUser(isActive ? 'active-row' : 'inactive-row')
    await query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, 'default', $2)`, [uid, isActive])
    expect(await history(uid, 'default')).toEqual({ hasAnyRow: true, hasOrgRow: true, deprovisionApplied: false })
    const before = await snapshot(uid)

    const res = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })

    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY')
    expect(JSON.stringify(res.body)).not.toContain(uid)
    const after = await snapshot(uid)
    expect(after).toEqual(before)
    expect(after.accounts).toEqual([])
    expect(after.memberships).toEqual([{ org_id: 'default', is_active: isActive }])
    expect(await auditCount(uid)).toBe(0)
  })

  it('applied deprovision evidence (no default-org row): 409 DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY, evidence stays applied, nothing is written', async () => {
    const uid = await seedSliceCUser('applied-evidence')
    const { orgId: fixtureOrg } = await seedAppliedEvidence(uid)
    // The fixture-org row the deprovision deactivated is history in ANY org, but not in `default`.
    expect(await history(uid, 'default')).toEqual({ hasAnyRow: true, hasOrgRow: false, deprovisionApplied: true })
    const before = await snapshot(uid)
    expect(before.eventStatuses).toEqual(['applied'])
    expect(before.effectStatuses.length).toBeGreaterThan(0)
    expect(new Set(before.effectStatuses)).toEqual(new Set(['applied']))
    expect(before.memberships).toEqual([{ org_id: fixtureOrg, is_active: false }])

    const res = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })

    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY')
    const after = await snapshot(uid)
    expect(after).toEqual(before)
    expect(after.accounts).toEqual([])
    expect(await auditCount(uid)).toBe(0)
  })

  it('the documented remedy works: after the deprovision-evidence restore the same request succeeds', async () => {
    const uid = await seedSliceCUser('remedy')
    const { orgId: fixtureOrg, eventId } = await seedAppliedEvidence(uid)

    const refused = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY')

    // The refusal left access_generation where the event recorded it, so the restore path still
    // accepts the event (a silent supersede would have closed it and bumped the generation).
    await restoreDeprovisionEvent({
      eventId,
      mode: 'admin_force',
      adminUserId: `b2-route-admin-${STAMP}`,
      confirm: true,
      note: 'slice C remedy rehearsal (real DB)',
    })
    expect(await history(uid, 'default')).toEqual({ hasAnyRow: true, hasOrgRow: false, deprovisionApplied: false })
    const restored = await snapshot(uid)
    expect(restored.eventStatuses).toEqual(['fully_resolved'])
    expect(new Set(restored.effectStatuses)).toEqual(new Set(['reversed']))
    expect(restored.memberships).toEqual([{ org_id: fixtureOrg, is_active: true }])

    const joined = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })
    expect(joined.status).toBe(200)
    accountIds.push(joined.body.data.account.id as string)
    const after = await snapshot(uid)
    expect(after.memberships).toEqual(
      [{ org_id: 'default', is_active: true }, { org_id: fixtureOrg, is_active: true }]
        .sort((a, b) => (a.org_id < b.org_id ? -1 : 1)),
    )
    expect(after.eventStatuses).toEqual(['fully_resolved'])
    expect(after.generation).toBe(restored.generation + 1)
  })

  it('a zero-row user without evidence: 200 with the full side-effect set (account, link, active default-org row, generation +1, one audit row)', async () => {
    const uid = await seedSliceCUser('zero-row')
    expect(await history(uid, 'default')).toEqual({ hasAnyRow: false, hasOrgRow: false, deprovisionApplied: false })
    const before = await snapshot(uid)
    expect(before.memberships).toEqual([])

    const res = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId: uid })

    expect(res.status).toBe(200)
    const accountId = res.body.data.account.id as string
    accountIds.push(accountId)
    expect(res.body.data.account).toMatchObject({ localUserId: uid, isActive: true, externalKey: `default:${uid}` })

    const account = await query<{ provider: string; external_user_id: string; external_key: string; is_active: boolean; org_id: string }>(
      `SELECT a.provider, a.external_user_id, a.external_key, a.is_active, i.org_id
         FROM directory_accounts a JOIN directory_integrations i ON i.id = a.integration_id
        WHERE a.id = $1`,
      [accountId],
    )
    expect(account.rows).toEqual([{ provider: 'local', external_user_id: uid, external_key: `default:${uid}`, is_active: true, org_id: 'default' }])
    const link = await query<{ local_user_id: string; link_status: string; match_strategy: string }>(
      `SELECT local_user_id, link_status, match_strategy FROM directory_account_links WHERE directory_account_id = $1`,
      [accountId],
    )
    expect(link.rows).toEqual([{ local_user_id: uid, link_status: 'linked', match_strategy: 'local_explicit' }])
    const after = await snapshot(uid)
    expect(after.memberships).toEqual([{ org_id: 'default', is_active: true }])
    expect(after.generation).toBe(before.generation + 1)
    expect(await auditCount(uid)).toBe(1)
    // The member-admission fields now say the guard would refuse a second attempt.
    expect(await history(uid, 'default')).toEqual({ hasAnyRow: true, hasOrgRow: true, deprovisionApplied: false })
  })
})



// POST /member-profiles. Exact flag 'true' or 404. Missing admin claim, or authenticatedTenantId
// other than 'default', is 403. Any directory_account_links row, an inactive member, or a foreign
// or archived department is 409 with no mutation. A clean member gets one name-only local account
// and a primary non-manager profile link that survives archive; user_orgs, generation, and #6079 stay put.
const MEMBER_PROFILE_PATH = '/api/admin/directory/local/member-profiles'
const MEMBER_PROFILE_FLAG = 'LOCAL_MEMBER_PROFILE_ENABLED'

describeIfDatabase('default-only local member profile registration (real DB, HTTP)', () => {
  const originalFlag = process.env[MEMBER_PROFILE_FLAG]
  const userIds: string[] = []
  const departmentIds: string[] = []
  const orgIds: string[] = []
  let adminId = ''
  function restoreFlag(): void {
    if (originalFlag === undefined) delete process.env[MEMBER_PROFILE_FLAG]
    else process.env[MEMBER_PROFILE_FLAG] = originalFlag
  }
  async function withFlag<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    if (value === undefined) delete process.env[MEMBER_PROFILE_FLAG]
    else process.env[MEMBER_PROFILE_FLAG] = value
    try { return await run() } finally { restoreFlag() }
  }
  async function forget(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    await query(`DELETE FROM directory_deprovision_effects WHERE local_user_id = ANY($1::text[])`, [ids])
    await query(`DELETE FROM directory_deprovision_events WHERE local_user_id = ANY($1::text[])`, [ids])
    await query(
      `DELETE FROM directory_accounts WHERE id IN (
         SELECT directory_account_id FROM directory_account_links WHERE local_user_id = ANY($1::text[]))`,
      [ids],
    )
    await query(`DELETE FROM user_orgs WHERE user_id = ANY($1::text[])`, [ids])
    await query(`DELETE FROM users WHERE id = ANY($1::text[])`, [ids])
  }
  beforeAll(async () => {
    adminId = await seedUser()
    await query(`UPDATE users SET role = 'admin', is_active = TRUE, activation_status = 'activated' WHERE id = $1`, [adminId])
    await query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, 'default', TRUE)`, [adminId])
  })
  afterEach(async () => {
    restoreFlag()
    await forget(userIds.splice(0))
    for (const id of departmentIds.splice(0)) await query(`DELETE FROM directory_departments WHERE id = $1`, [id])
    const orgs = orgIds.splice(0)
    if (orgs.length > 0) await query(`DELETE FROM directory_integrations WHERE org_id = ANY($1::text[])`, [orgs])
  })
  afterAll(async () => { restoreFlag(); if (adminId) await forget([adminId]) })
  async function trackMember(isActive = true): Promise<string> {
    const id = await seedUser()
    userIds.push(id)
    await query(`UPDATE users SET is_active = $2, activation_status = 'activated' WHERE id = $1`, [id, isActive])
    await query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, 'default', TRUE)`, [id])
    return id
  }
  async function createDepartment(): Promise<string> {
    const created = await request(adminApp).post('/api/admin/directory/local/departments').send({ name: fixtureName('mprof') })
    expect(created.status).toBe(200)
    departmentIds.push(created.body.data.department.id as string)
    return created.body.data.department.id as string
  }
  function profileAgent(userId: string, tenantId: string, claimRole: string | null) {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const authed = req as express.Request & { authenticatedTenantId?: string; user?: { id: string; role?: string; authenticatedTenantId: string } }
      authed.authenticatedTenantId = tenantId
      authed.user = claimRole === null ? { id: userId, authenticatedTenantId: tenantId } : { id: userId, role: claimRole, authenticatedTenantId: tenantId }
      next()
    })
    app.use('/api/admin/directory/local', adminDirectoryLocalRouter())
    return request(app)
  }
  const adminAgent = () => profileAgent(adminId, 'default', 'admin')
  async function seen(userId: string) {
    const memberships = await query<{ org_id: string; is_active: boolean }>(
      `SELECT org_id, is_active FROM user_orgs WHERE user_id = $1 ORDER BY org_id`, [userId],
    )
    const generation = await query<{ g: string }>(`SELECT COALESCE(access_generation, 0)::text AS g FROM users WHERE id = $1`, [userId])
    const links = await query<{
      provider: string; name: string; email: string | null; mobile: string | null; is_active: boolean; org_id: string
      link_status: string; match_strategy: string | null; department_id: string | null; is_primary: boolean | null; is_manager: boolean | null
    }>(
      `SELECT a.provider, a.name, a.email, a.mobile, a.is_active, i.org_id, l.link_status, l.match_strategy,
              ad.directory_department_id::text AS department_id, ad.is_primary, ad.is_manager
         FROM directory_account_links l
         JOIN directory_accounts a ON a.id = l.directory_account_id
         JOIN directory_integrations i ON i.id = a.integration_id
         LEFT JOIN directory_account_departments ad ON ad.directory_account_id = a.id
        WHERE l.local_user_id = $1 ORDER BY l.link_status, l.match_strategy, ad.directory_department_id`,
      [userId],
    )
    return { memberships: memberships.rows, generation: generation.rows[0]?.g ?? '0', links: links.rows }
  }
  function profileLink(departmentId: string, isActive: boolean) {
    return {
      provider: 'local', name: 'Route Test User', email: null, mobile: null, is_active: isActive, org_id: 'default',
      link_status: 'profile', match_strategy: 'local_member_profile', department_id: departmentId, is_primary: true, is_manager: false,
    }
  }

  it('registers a clean member and keeps the profile link, org row, and generation through archive', async () => {
    const localUserId = await trackMember()
    const departmentId = await createDepartment()
    const before = await seen(localUserId)
    expect(before.links).toEqual([])
    await withFlag('true', async () => {
      const agent = adminAgent()
      const res = await agent.post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId })
      expect(res.status).toBe(200)
      const accountId = res.body.data.accountId as string
      expect(res.body).toEqual({ ok: true, data: { localUserId, departmentId, accountId } })
      expect(await seen(localUserId)).toEqual({ ...before, links: [profileLink(departmentId, true)] })
      expect((await agent.post(`/api/admin/directory/local/accounts/${accountId}/archive`).send({})).status).toBe(200)
      expect(await seen(localUserId)).toEqual({ ...before, links: [profileLink(departmentId, false)] })
      expect(await listLocalProfileDepartments(adminId, localUserId)).toEqual([])
      await agent.post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId }).expect(409)
      expect(await seen(localUserId)).toEqual({ ...before, links: [profileLink(departmentId, false)] })
      const audit = await query(
        "SELECT action_details FROM audit_logs WHERE action = 'directory.local_member_profile.create' AND resource_id = $1",
        [accountId],
      )
      expect(audit.rows).toEqual([{ action_details: { adminUserId: adminId } }])
    })
  })

  it.each([
    ['patch name', (accountId: string) =>
      profileAgent(adminId, 'other', 'admin').patch(`/api/admin/directory/local/accounts/${accountId}`).send({ name: 'changed' })],
    ['post membership', (accountId: string, _departmentA: string, departmentB: string) =>
      profileAgent(adminId, 'other', 'admin').post('/api/admin/directory/local/memberships').send({ accountId, departmentId: departmentB })],
    ['patch primary', (accountId: string, departmentA: string) =>
      profileAgent(adminId, 'other', 'admin').patch(`/api/admin/directory/local/memberships/${accountId}:${departmentA}`).send({ isPrimary: true })],
    ['archive other tenant', (accountId: string) =>
      profileAgent(adminId, 'other', 'admin').post(`/api/admin/directory/local/accounts/${accountId}/archive`).send({})],
    ['archive without live admin', async (accountId: string) =>
      profileAgent(await trackMember(), 'default', 'admin').post(`/api/admin/directory/local/accounts/${accountId}/archive`).send({})],
  ] as const)('%s returns 404 and leaves the profile and disabled source unchanged', async (_label, send) => {
    const localUserId = await trackMember()
    const departmentA = await createDepartment()
    const departmentB = await createDepartment()
    const created = await withFlag('true', async () => adminAgent().post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId: departmentA }))
    expect(created.status).toBe(200)
    const accountId = created.body.data.accountId as string
    const before = await seen(localUserId)
    await withFlag('false', async () => {
      await query(`UPDATE directory_integrations SET status='disabled' WHERE id=(SELECT integration_id FROM directory_accounts WHERE id=$1)`, [accountId])
      try {
        const res = await send(accountId, departmentA, departmentB)
        expect(res.status).toBe(404)
        expect(await seen(localUserId)).toEqual(before)
        const integration = await query<{ status: string }>(`SELECT status FROM directory_integrations WHERE id=(SELECT integration_id FROM directory_accounts WHERE id=$1)`, [accountId])
        expect(integration.rows[0]?.status).toBe('disabled')
      } finally {
        await query(`UPDATE directory_integrations SET status='active' WHERE id=(SELECT integration_id FROM directory_accounts WHERE id=$1)`, [accountId])
      }
    })
  })

  it('uses the profile only for an active member’s directory department, never for authority or manager status', async () => {
    const localUserId = await trackMember()
    const departmentId = await createDepartment()
    const agent = adminAgent()
    const accountId = await withFlag('true', async () => {
      const created = await agent.post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId }).expect(200)
      return created.body.data.accountId as string
    })
    await agent.patch(`/api/admin/directory/local/memberships/${accountId}:${departmentId}`).send({ isManager: true }).expect(404)
    const relations = async () => {
      const input = { user: '$2::text', prospectiveParam: 3 }
      const result = await query(`WITH members AS (${activeMembers})
        SELECT ${globalVouchExists(input)} AS global_vouch,
               ${orgVouchExists({ ...input, orgParam: 1 })} AS org_vouch,
               (SELECT person->>'department' FROM json_array_elements((${phoneRelations()})->'people') person
                 WHERE person->>'id' = $2) AS department`, ['default', localUserId, []])
      return result.rows
    }
    const hidden = [{ global_vouch: false, org_vouch: false, department: null }]
    await withFlag('false', async () => expect(await relations()).toEqual(hidden))
    await withFlag('true', async () => {
      expect(await relations()).toEqual([{ ...hidden[0], department: departmentId }])
      await query("UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1 AND org_id = 'default'", [localUserId])
      expect(await relations()).toEqual(hidden)
    })
  })

  it('a stale admin claim or a second active organization cannot create a profile', async () => {
    const localUserId = await trackMember()
    const departmentId = await createDepartment()
    await withFlag('true', async () => {
      const stale = profileAgent(await trackMember(), 'default', 'admin')
      const before = await seen(localUserId)
      await stale.post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId }).expect(409)
      expect(await seen(localUserId)).toEqual(before)
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [localUserId, fixtureName('extra')])
      const multiOrg = await seen(localUserId)
      await adminAgent().post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId }).expect(409)
      expect(await seen(localUserId)).toEqual(multiOrg)
    })
  })

  it('two parallel creates yield one profile and one 409 without moving org membership or generation', async () => {
    const localUserId = await trackMember()
    const departmentId = await createDepartment()
    const before = await seen(localUserId)
    await withFlag('true', async () => {
      const agent = adminAgent()
      const body = { localUserId, departmentId }
      const [first, second] = await Promise.all([agent.post(MEMBER_PROFILE_PATH).send(body), agent.post(MEMBER_PROFILE_PATH).send(body)])
      expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 409])
      const winner = first.status === 200 ? first : second
      const loser = first.status === 409 ? first : second
      expect(winner.body).toEqual({ ok: true, data: { localUserId, departmentId, accountId: winner.body.data.accountId } })
      expect(loser.body.ok).toBe(false)
      expect(await seen(localUserId)).toEqual({ ...before, links: [profileLink(departmentId, true)] })
    })
  })

  it('keeps the winning primary department when two different departments compete for one member', async () => {
    const localUserId = await trackMember()
    const choices = [await createDepartment(), await createDepartment()]
    const before = await seen(localUserId)
    await withFlag('true', async () => {
      const agent = adminAgent()
      const available = await listLocalProfileDepartments(adminId, localUserId)
      expect(available.map(item => item.id)).toEqual(expect.arrayContaining(choices))
      const results = await Promise.all(choices.map(departmentId =>
        agent.post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId }),
      ))
      expect(results.map(response => response.status).sort()).toEqual([200, 409])
      const index = results.findIndex(response => response.status === 200)
      const departmentId = choices[index]
      const accountId = results[index].body.data.accountId
      expect(results[index].body).toEqual({ ok: true, data: { localUserId, departmentId, accountId } })
      expect(['DIRECTORY_LOCAL_CONFLICT', 'USER_ACCESS_BUSY']).toContain(results[1 - index].body.error.code)
      const retry = await agent.post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId: choices[1 - index] }).expect(409)
      expect(retry.body.error.code).toBe('DIRECTORY_LOCAL_CONFLICT')
      expect(await listLocalProfileDepartments(adminId, localUserId)).toEqual([])
      expect(await seen(localUserId)).toEqual({ ...before, links: [profileLink(departmentId, true)] })
      const saved = await query(
        'SELECT directory_account_id, directory_department_id FROM directory_account_departments WHERE directory_account_id = $1',
        [accountId],
      )
      expect(saved.rows).toEqual([{ directory_account_id: accountId, directory_department_id: departmentId }])
    })
  })

  it('rolls back both the account and its link when the primary department insert fails, then permits one retry', async () => {
    const localUserId = await trackMember()
    const departmentId = await createDepartment()
    const before = await seen(localUserId)
    const body = { localUserId, departmentId }
    const key = `default:${localUserId}`
    const probe = `profile_proof_${randomUUID().replace(/-/g, '')}`
    const stored = async () => (await query(
      `SELECT (SELECT count(*)::int FROM directory_accounts WHERE provider = 'local' AND external_key = $1) AS accounts,
              (SELECT count(*)::int FROM directory_account_links WHERE local_user_id = $2) AS links,
              (SELECT count(*)::int FROM directory_account_departments WHERE directory_department_id = $3) AS departments`,
      [key, localUserId, departmentId],
    )).rows[0]

    // The HTTP request uses another connection. A sequence records reaching the last insert even on rollback.
    expect(departmentId).toMatch(/^[0-9a-f-]{36}$/)
    await withFlag('true', async () => {
      const agent = adminAgent()
      await query(`CREATE SEQUENCE ${probe}`)
      try {
        await query(`CREATE FUNCTION ${probe}() RETURNS trigger LANGUAGE plpgsql AS $body$
          BEGIN
            IF EXISTS (SELECT FROM directory_accounts a JOIN directory_account_links l ON l.directory_account_id = a.id
                        WHERE a.id = NEW.directory_account_id AND l.link_status = 'profile'
                          AND a.external_key = 'default:' || l.local_user_id) THEN
              PERFORM nextval('${probe}');
            END IF;
            RAISE EXCEPTION 'synthetic primary department failure';
          END
        $body$`)
        await query(`CREATE TRIGGER ${probe} AFTER INSERT ON directory_account_departments
          FOR EACH ROW WHEN (NEW.is_primary AND NEW.directory_department_id = '${departmentId}'::uuid)
          EXECUTE FUNCTION ${probe}()`)
        const failed = await agent.post(MEMBER_PROFILE_PATH).send(body).expect(500)
        expect(failed.body).toEqual({
          ok: false, error: { code: 'DIRECTORY_LOCAL_INTERNAL_ERROR', message: 'Failed to create local member profile' },
        })
        expect((await query(`SELECT last_value::int, is_called FROM ${probe}`)).rows).toEqual([{ last_value: 1, is_called: true }])
        expect(await stored()).toEqual({ accounts: 0, links: 0, departments: 0 })
        expect((await listLocalProfileDepartments(adminId, localUserId)).map(item => item.id)).toContain(departmentId)
        expect(await seen(localUserId)).toEqual(before)
      } catch (error) {
        // The suite teardown follows links and cannot find an orphan left by a broken transaction.
        await query("DELETE FROM directory_accounts WHERE provider = 'local' AND external_key = $1", [key])
        throw error
      } finally {
        await query(`DROP TRIGGER IF EXISTS ${probe} ON directory_account_departments`)
        await query(`DROP FUNCTION IF EXISTS ${probe}()`)
        await query(`DROP SEQUENCE ${probe}`)
      }

      const retry = await agent.post(MEMBER_PROFILE_PATH).send(body).expect(200)
      const account = await query("SELECT id FROM directory_accounts WHERE provider = 'local' AND external_key = $1", [key])
      expect(account.rows).toEqual([{ id: retry.body.data.accountId }])
      expect(retry.body).toEqual({ ok: true, data: { ...body, accountId: account.rows[0].id } })
      expect(await seen(localUserId)).toEqual({ ...before, links: [profileLink(departmentId, true)] })
      await agent.post(MEMBER_PROFILE_PATH).send(body).expect(409)
      expect(await stored()).toEqual({ accounts: 1, links: 1, departments: 1 })
      expect(await seen(localUserId)).toEqual({ ...before, links: [profileLink(departmentId, true)] })
    })
  })

  it('ordinary join of a default member stays 409 DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY (#6079)', async () => {
    const localUserId = await trackMember()
    const before = await seen(localUserId)
    await withFlag('true', async () => {
      const res = await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId })
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY')
      expect(JSON.stringify(res.body)).not.toContain(localUserId)
      expect(await seen(localUserId)).toEqual(before)
    })
  })

  it.each(['inactive', 'foreign-dept', 'archived-dept', 'existing-link'])('%s is 409 and does not mutate links or org membership', async (kind) => {
    let localUserId: string
    let departmentId: string
    if (kind === 'existing-link') {
      localUserId = await seedUser()
      userIds.push(localUserId)
      expect((await request(adminApp).post('/api/admin/directory/local/accounts').send({ localUserId })).status).toBe(200)
      departmentId = await createDepartment()
    } else {
      localUserId = await trackMember(kind !== 'inactive')
      if (kind === 'foreign-dept') {
        const orgId = `b2-mprof-${STAMP}-${randomUUID().slice(0, 8)}`
        orgIds.push(orgId)
        const integration = await query<{ id: string }>(
          `INSERT INTO directory_integrations (name, corp_id, org_id, provider, status, default_deprovision_policy, sync_enabled)
           VALUES ($1, 'local:' || $1, $1, 'local', 'active', 'mark_inactive', FALSE) RETURNING id::text AS id`,
          [orgId],
        )
        const inserted = await query<{ id: string }>(
          `INSERT INTO directory_departments (integration_id, provider, external_department_id, name, is_active, raw)
           VALUES ($1::uuid, 'local', $2, $2, TRUE, '{}'::jsonb) RETURNING id::text AS id`,
          [integration.rows[0].id, `${orgId}-dept`],
        )
        departmentIds.push(inserted.rows[0].id)
        departmentId = inserted.rows[0].id
      } else {
        departmentId = await createDepartment()
        if (kind === 'archived-dept') {
          expect((await request(adminApp).post(`/api/admin/directory/local/departments/${departmentId}/archive`)).status).toBe(200)
        }
      }
    }
    const before = await seen(localUserId)
    expect(before.links.map((link) => [link.link_status, link.match_strategy])).toEqual(
      kind === 'existing-link' ? [['linked', 'local_explicit']] : [],
    )
    await withFlag('true', async () => {
      const res = await adminAgent().post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId })
      expect(res.status).toBe(409)
      expect(res.body.ok).toBe(false)
    })
    expect(await seen(localUserId)).toEqual(before)
  })

  it('rejects smuggled and malformed bodies before writing', async () => {
    const localUserId = await trackMember()
    const departmentId = await createDepartment()
    const before = await seen(localUserId)
    await withFlag('true', async () => {
      const agent = adminAgent()
      const smuggled = await agent.post(MEMBER_PROFILE_PATH).send({
        localUserId, departmentId, org_id: 'attacker-org', corp_id: 'evil-corp', orgId: 'attacker-org', corpId: 'evil-corp',
        email: 'injected@example.test', mobile: '15550001111', isManager: true, linkStatus: 'linked', matchStrategy: 'local_explicit',
      })
      expect(smuggled.status).toBe(400)
      expect(smuggled.body.error.code).toBe('DIRECTORY_LOCAL_UNKNOWN_FIELDS')
      for (const body of [{ localUserId, departmentId: 'not-a-uuid' }, { localUserId, departmentId: 123 }, { localUserId: 123, departmentId }, { departmentId }, { localUserId }, {}]) {
        const res = await agent.post(MEMBER_PROFILE_PATH).send(body)
        expect(res.status).toBe(400)
        expect(res.body.error.code).toBe('DIRECTORY_LOCAL_INVALID_INPUT')
      }
    })
    expect(await seen(localUserId)).toEqual(before)
  })

  it.each([undefined, '', 'false', 'TRUE', 'True', '1', ' true ', 'true '])('flag %j leaves member-profiles closed', async (value) => {
    const localUserId = await trackMember()
    const departmentId = await createDepartment()
    const before = await seen(localUserId)
    await withFlag(value, async () => {
      expect((await adminAgent().post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId })).status).toBe(404)
    })
    expect(await seen(localUserId)).toEqual(before)
  })

  it.each([['other-tenant', 'admin'], ['Default', 'admin'], ['default ', 'admin'], ['default', null]] as const)(
    'tenant %j claim %j is 403 and writes nothing', async (tenantId, claimRole) => {
      const localUserId = await trackMember()
      const departmentId = await createDepartment()
      const before = await seen(localUserId)
      await withFlag('true', async () => {
        const actorId = claimRole === null ? `b2-mprof-noclaim-${STAMP}` : adminId
        const res = await profileAgent(actorId, tenantId, claimRole).post(MEMBER_PROFILE_PATH).send({ localUserId, departmentId })
        expect(res.status).toBe(403)
        expect(res.body.ok).toBe(false)
      })
      expect(await seen(localUserId)).toEqual(before)
    },
  )
})
