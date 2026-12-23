/**
 * E-learning L2 delegated administration gate against real PostgreSQL.
 * DATABASE_URL is mandatory; missing infrastructure must fail, never skip.
 */
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool, type PoolClient } from 'pg'

import {
  ELEARNING_ADMIN_SCOPE_ACTIVE_UNIQ,
  ELEARNING_ADMIN_SCOPE_STATE_TRIGGER,
  ELEARNING_ADMIN_SCOPES_TABLE,
  ELEARNING_OBJECT_ACL_COURSE_ACTIVE_UNIQ,
  ELEARNING_OBJECT_ACL_PLAN_ACTIVE_UNIQ,
  ELEARNING_OBJECT_ACL_STATE_TRIGGER,
  ELEARNING_OBJECT_ACL_TABLE,
} from '../../src/db/migrations/zzzz20260826200000_create_elearning_admin_scope_acl'
import {
  assertElearningRulesWithinAdminScope,
  assertElearningUsersWithinAdminScope,
  authorizeElearningObjectAction,
  ElearningAdminAccessError,
  replaceElearningAdminScopes,
  replaceElearningObjectAcl,
  type ElearningAdminAccessDb,
  type ElearningAdminAccessQueryable,
} from '../../src/services/elearning-admin-access'

import {
  getElearningCourseScopeAuthorized,
  listElearningScopeCourses,
  searchElearningCourseScopeAssignees,
  searchElearningCourseScopeOptions,
  setElearningCourseScopeAuthorized,
} from '../../src/services/elearning-admin-operations'
import { publishElearningContentCourse } from '../../src/services/elearning-content-course-publish'
import { storeElearningContentRevision } from '../../src/services/elearning-content-revision-postgres'

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) {
  throw new Error(
    'e-learning admin-access DB gate requires DATABASE_URL; refusing skip-shaped green',
  )
}

const pool = new Pool({ connectionString: DATABASE_URL, max: 6 })
// IDs double as names, so the unique suffix must not match initials such as ZN or ZS.
const NS = `el-admin-${process.pid}-${Date.now()}`

async function exec(target: Pool | PoolClient, sql: string, params?: unknown[]) {
  const result = await target.query(sql, params as never)
  return {
    rows: result.rows as Array<Record<string, unknown>>,
    rowCount: result.rowCount,
  }
}

class PoolDb implements ElearningAdminAccessDb {
  constructor(private readonly connectionPool: Pool = pool) {}

  async query(sql: string, params?: unknown[]) {
    return exec(this.connectionPool, sql, params)
  }

  async transaction<T>(
    handler: (tx: ElearningAdminAccessQueryable) => Promise<T>,
  ): Promise<T> {
    const client = await this.connectionPool.connect()
    try {
      await client.query('BEGIN')
      const value = await handler({ query: (sql, params) => exec(client, sql, params) })
      await client.query('COMMIT')
      return value
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
}

const db = new PoolDb()
const ORG_A = `${NS}-org-a`
const ORG_B = `${NS}-org-b`
const OWNER = `${NS}-owner`
const GLOBAL_ADMIN = `${NS}-global-admin`
const COLLABORATOR = `${NS}-collaborator`
const MANAGER = `${NS}-manager`
const ROOT_USER = `${NS}-root-user`
const CHILD_USER = `${NS}-child-user`
const OUTSIDE_USER = `${NS}-outside-user`
const ORG_B_USER = `${NS}-org-b-user`

const INTEGRATION_A = randomUUID()
const INTEGRATION_B = randomUUID()
const ROOT_A = randomUUID()
const CHILD_A = randomUUID()
const ROOT_OUTSIDE = randomUUID()
const ROOT_ORG_B = randomUUID()
const COURSE_A = randomUUID()
const COURSE_B = randomUUID()
const PLAN_A = randomUUID()

function expectCode(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(ElearningAdminAccessError)
  expect((error as ElearningAdminAccessError).code).toBe(code)
  expect(`${(error as Error).message}\n${(error as Error).stack ?? ''}`)
    .not.toContain(NS)
}

async function expectSqlState(
  expected: string,
  action: (client: PoolClient) => Promise<unknown>,
): Promise<void> {
  const client = await pool.connect()
  let caught: unknown
  try {
    await client.query('BEGIN')
    await client.query('SAVEPOINT negative')
    try {
      await action(client)
    } catch (error) {
      caught = error
    }
    await client.query('ROLLBACK TO SAVEPOINT negative')
    await client.query('COMMIT')
  } finally {
    client.release()
  }
  expect(caught).toBeDefined()
  expect((caught as { code?: string }).code).toBe(expected)
}

async function seedUser(userId: string, orgId: string): Promise<void> {
  await pool.query(
    `INSERT INTO users (
       id, email, name, password_hash, role, permissions,
       is_active, is_admin, activation_status, local_password_set,
       must_change_password, created_at, updated_at
     ) VALUES (
       $1, $2, $1, 'x', 'user', '[]'::jsonb,
       TRUE, FALSE, 'activated', TRUE, FALSE, now(), now()
     )`,
    [userId, `${randomUUID()}@elearning-admin.test`],
  )
  await pool.query(
    `INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)`,
    [userId, orgId],
  )
}

async function seedDirectoryUser(
  userId: string,
  integrationId: string,
  departmentId: string,
): Promise<void> {
  const accountId = randomUUID()
  const external = `${NS}-${randomUUID()}`
  await pool.query(
    `INSERT INTO directory_accounts (
       id, integration_id, provider, external_user_id, external_key,
       name, is_active
     ) VALUES ($1, $2, 'dingtalk', $3, $3, $4, TRUE)`,
    [accountId, integrationId, external, userId],
  )
  await pool.query(
    `INSERT INTO directory_account_departments (
       directory_account_id, directory_department_id, is_primary
     ) VALUES ($1, $2, TRUE)`,
    [accountId, departmentId],
  )
  await pool.query(
    `INSERT INTO directory_account_links (
       id, directory_account_id, local_user_id, link_status
     ) VALUES ($1, $2, $3, 'linked')`,
    [randomUUID(), accountId, userId],
  )
}

beforeAll(async () => {
  for (const [userId, orgId] of [
    [OWNER, ORG_A],
    [GLOBAL_ADMIN, ORG_A],
    [COLLABORATOR, ORG_A],
    [MANAGER, ORG_A],
    [ROOT_USER, ORG_A],
    [CHILD_USER, ORG_A],
    [OUTSIDE_USER, ORG_A],
    [ORG_B_USER, ORG_B],
  ] as const) {
    await seedUser(userId, orgId)
  }

  await pool.query(
    `INSERT INTO directory_integrations (
       id, org_id, provider, name, status, corp_id
     ) VALUES
       ($1, $2, 'dingtalk', $3, 'active', $4),
       ($5, $6, 'dingtalk', $7, 'active', $8)`,
    [
      INTEGRATION_A,
      ORG_A,
      `${NS}-integration-a`,
      `${NS}-corp-a`,
      INTEGRATION_B,
      ORG_B,
      `${NS}-integration-b`,
      `${NS}-corp-b`,
    ],
  )
  await pool.query(
    `INSERT INTO directory_departments (
       id, integration_id, provider, external_department_id,
       external_parent_department_id, name, is_active
     ) VALUES
       ($1, $2, 'dingtalk', 'root-a', NULL, 'Root A', TRUE),
       ($3, $2, 'dingtalk', 'child-a', 'root-a', 'Child A', TRUE),
       ($4, $2, 'dingtalk', 'root-outside', NULL, 'Outside', TRUE),
       ($5, $6, 'dingtalk', 'root-org-b', NULL, 'Org B', TRUE)`,
    [ROOT_A, INTEGRATION_A, CHILD_A, ROOT_OUTSIDE, ROOT_ORG_B, INTEGRATION_B],
  )
  await seedDirectoryUser(ROOT_USER, INTEGRATION_A, ROOT_A)
  await seedDirectoryUser(CHILD_USER, INTEGRATION_A, CHILD_A)
  await seedDirectoryUser(OUTSIDE_USER, INTEGRATION_A, ROOT_OUTSIDE)
  await seedDirectoryUser(ORG_B_USER, INTEGRATION_B, ROOT_ORG_B)

  await pool.query(
    `INSERT INTO elearning_courses (id, org_id, title, status, created_by)
     VALUES
       ($1, $2, 'Admin ACL course A', 'active', $3),
       ($4, $5, 'Admin ACL course B', 'active', $6)`,
    [COURSE_A, ORG_A, OWNER, COURSE_B, ORG_B, ORG_B_USER],
  )
  await pool.query(
    `INSERT INTO elearning_training_plans (
       id, org_id, title, status, created_by
     ) VALUES ($1, $2, 'Admin ACL plan A', 'active', $3)`,
    [PLAN_A, ORG_A, OWNER],
  )
})

afterAll(async () => {
  // Concurrent writers commit real revisions. Remove this suite's scopes before
  // the scope migration suite checks that an unused schema can roll back.
  try {
    await db.transaction(async tx => {
      const guards = [
        ['elearning_courses', 'trg_elearning_courses_scope_identity_guard'],
        ['elearning_scope_revision_rules', 'trg_elearning_scope_revision_rules_deny_mutation'],
        ['elearning_scope_revisions', 'trg_elearning_scope_revisions_deny_mutation'],
      ]
      for (const [table, trigger] of guards) {
        await tx.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`)
      }
      await tx.query('UPDATE elearning_courses SET scope_id = NULL WHERE org_id = $1 AND scope_id IS NOT NULL', [ORG_A])
      await tx.query('UPDATE elearning_scopes SET active_revision_id = NULL, latest_revision_id = NULL WHERE org_id = $1', [ORG_A])
      for (const table of ['elearning_scope_revision_rules', 'elearning_scope_revisions', 'elearning_scopes']) {
        await tx.query(`DELETE FROM ${table} WHERE org_id = $1`, [ORG_A])
      }
      for (const [table, trigger] of guards) {
        await tx.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`)
      }
    })
  } finally {
    await pool.end()
  }
})

describe('e-learning delegated administration schema', () => {
  it('installs closed same-org FK/index/trigger contracts', async () => {
    const tables = await pool.query(
      `SELECT tablename
       FROM pg_tables
       WHERE schemaname = current_schema()
         AND tablename = ANY($1::text[])
       ORDER BY tablename`,
      [[ELEARNING_ADMIN_SCOPES_TABLE, ELEARNING_OBJECT_ACL_TABLE]],
    )
    expect(tables.rows.map((row) => row.tablename)).toEqual([
      ELEARNING_ADMIN_SCOPES_TABLE,
      ELEARNING_OBJECT_ACL_TABLE,
    ])

    const indexes = await pool.query(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = current_schema()
         AND indexname = ANY($1::text[])
       ORDER BY indexname`,
      [[
        ELEARNING_ADMIN_SCOPE_ACTIVE_UNIQ,
        ELEARNING_OBJECT_ACL_COURSE_ACTIVE_UNIQ,
        ELEARNING_OBJECT_ACL_PLAN_ACTIVE_UNIQ,
      ]],
    )
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      ELEARNING_ADMIN_SCOPE_ACTIVE_UNIQ,
      ELEARNING_OBJECT_ACL_COURSE_ACTIVE_UNIQ,
      ELEARNING_OBJECT_ACL_PLAN_ACTIVE_UNIQ,
    ])

    const triggers = await pool.query(
      `SELECT tgname
       FROM pg_trigger
       WHERE tgrelid = ANY($1::regclass[])
         AND NOT tgisinternal
         AND tgname = ANY($2::text[])
       ORDER BY tgname`,
      [[ELEARNING_ADMIN_SCOPES_TABLE, ELEARNING_OBJECT_ACL_TABLE], [
        ELEARNING_ADMIN_SCOPE_STATE_TRIGGER,
        ELEARNING_OBJECT_ACL_STATE_TRIGGER,
      ]],
    )
    expect(triggers.rows.map((row) => row.tgname)).toEqual([
      ELEARNING_ADMIN_SCOPE_STATE_TRIGGER,
      ELEARNING_OBJECT_ACL_STATE_TRIGGER,
    ])

    const constraints = await pool.query(
      `SELECT conname
       FROM pg_constraint
       WHERE conrelid = ANY($1::regclass[])
       ORDER BY conname`,
      [[ELEARNING_ADMIN_SCOPES_TABLE, ELEARNING_OBJECT_ACL_TABLE]],
    )
    const names = constraints.rows.map((row) => row.conname)
    expect(names).toEqual(expect.arrayContaining([
      'elearning_admin_scopes_user_org_fk',
      'elearning_admin_scopes_integration_org_fk',
      'elearning_admin_scopes_department_fk',
      'elearning_object_acl_object_xor_chk',
      'elearning_object_acl_action_chk',
      'elearning_object_acl_course_fk',
      'elearning_object_acl_training_plan_fk',
      'elearning_object_acl_grantee_org_fk',
    ]))
  })

  it('rejects cross-org scope, object, grantee, invalid-action, and XOR rows', async () => {
    await expectSqlState('23503', (client) => client.query(
      `INSERT INTO elearning_admin_scopes (
         org_id, user_id, directory_integration_id, directory_provider,
         directory_department_id, include_children, granted_by
       ) VALUES ($1, $2, $3, 'dingtalk', $4, TRUE, $5)`,
      [ORG_A, MANAGER, INTEGRATION_B, ROOT_ORG_B, OWNER],
    ))
    await expectSqlState('23503', (client) => client.query(
      `INSERT INTO elearning_object_acl (
         org_id, course_id, grantee_user_id, action, granted_by
       ) VALUES ($1, $2, $3, 'track', $4)`,
      [ORG_A, COURSE_B, COLLABORATOR, OWNER],
    ))
    await expectSqlState('23503', (client) => client.query(
      `INSERT INTO elearning_object_acl (
         org_id, course_id, grantee_user_id, action, granted_by
       ) VALUES ($1, $2, $3, 'track', $4)`,
      [ORG_A, COURSE_A, ORG_B_USER, OWNER],
    ))
    await expectSqlState('23514', (client) => client.query(
      `INSERT INTO elearning_object_acl (
         org_id, course_id, grantee_user_id, action, granted_by
       ) VALUES ($1, $2, $3, 'edit', $4)`,
      [ORG_A, COURSE_A, COLLABORATOR, OWNER],
    ))
    await expectSqlState('23514', (client) => client.query(
      `INSERT INTO elearning_object_acl (
         org_id, course_id, training_plan_id, grantee_user_id,
         action, granted_by
       ) VALUES ($1, $2, $3, $4, 'track', $5)`,
      [ORG_A, COURSE_A, PLAN_A, COLLABORATOR, OWNER],
    ))
  })
})

describe('e-learning delegated admin scope evaluation', () => {
  it('replaces scopes idempotently and preserves changed/revoked rows as history', async () => {
    await expect(replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'initial root scope',
      scopes: [{ departmentId: ROOT_A, includeChildren: true }],
    })).resolves.toMatchObject({ duplicate: false, scopeCount: 1 })
    await expect(replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'replayed root scope',
      scopes: [{ departmentId: ROOT_A, includeChildren: true }],
    })).resolves.toMatchObject({ duplicate: true, scopeCount: 1 })
    await expect(replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'restrict root scope',
      scopes: [{ departmentId: ROOT_A, includeChildren: false }],
    })).resolves.toMatchObject({ duplicate: false, scopeCount: 1 })
    await expect(replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'remove delegated scope',
      scopes: [],
    })).resolves.toMatchObject({ duplicate: false, scopeCount: 0 })

    const history = await pool.query(
      `SELECT include_children, revoked_at IS NOT NULL AS revoked
       FROM elearning_admin_scopes
       WHERE org_id = $1 AND user_id = $2
       ORDER BY created_at ASC, id ASC`,
      [ORG_A, MANAGER],
    )
    expect(history.rows).toEqual([
      { include_children: true, revoked: true },
      { include_children: false, revoked: true },
    ])
  })

  it('covers descendants only through include_children and denies every uncovered user', async () => {
    await replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'expand root scope',
      scopes: [{ departmentId: ROOT_A, includeChildren: true }],
    })
    await expect(assertElearningUsersWithinAdminScope(db, {
      orgId: ORG_A,
      actorId: MANAGER,
      isGlobalAdmin: false,
      userIds: [ROOT_USER, CHILD_USER],
    })).resolves.toBeUndefined()
    await expect(assertElearningUsersWithinAdminScope(db, {
      orgId: ORG_A,
      actorId: MANAGER,
      isGlobalAdmin: false,
      userIds: [OUTSIDE_USER],
    })).rejects.toMatchObject({ code: 'target_out_of_scope' })

    await replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'exact root only',
      scopes: [{ departmentId: ROOT_A, includeChildren: false }],
    })
    await expect(assertElearningUsersWithinAdminScope(db, {
      orgId: ORG_A,
      actorId: MANAGER,
      isGlobalAdmin: false,
      userIds: [ROOT_USER],
    })).resolves.toBeUndefined()
    await expect(assertElearningUsersWithinAdminScope(db, {
      orgId: ORG_A,
      actorId: MANAGER,
      isGlobalAdmin: false,
      userIds: [CHILD_USER],
    })).rejects.toMatchObject({ code: 'target_out_of_scope' })
  })

  it('denies dynamic scope rules and proves department expansion structurally', async () => {
    for (const rule of [
      { subjectType: 'all', subjectRef: null, includeChildren: false },
      { subjectType: 'position', subjectRef: 'engineer', includeChildren: false },
      { subjectType: 'role', subjectRef: 'manager', includeChildren: false },
    ] as const) {
      await expect(assertElearningRulesWithinAdminScope(db, {
        orgId: ORG_A,
        actorId: MANAGER,
        isGlobalAdmin: false,
        rules: [rule],
      })).rejects.toMatchObject({ code: 'target_out_of_scope' })
    }
    await expect(assertElearningRulesWithinAdminScope(db, {
      orgId: ORG_A,
      actorId: MANAGER,
      isGlobalAdmin: false,
      rules: [{
        subjectType: 'department',
        subjectRef: ROOT_A,
        includeChildren: false,
      }],
    })).resolves.toBeUndefined()
    await expect(assertElearningRulesWithinAdminScope(db, {
      orgId: ORG_A,
      actorId: MANAGER,
      isGlobalAdmin: false,
      rules: [{
        subjectType: 'department',
        subjectRef: ROOT_A,
        includeChildren: true,
      }],
    })).rejects.toMatchObject({ code: 'target_out_of_scope' })

    await replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'expand root again',
      scopes: [{ departmentId: ROOT_A, includeChildren: true }],
    })
    await expect(assertElearningRulesWithinAdminScope(db, {
      orgId: ORG_A,
      actorId: MANAGER,
      isGlobalAdmin: false,
      rules: [{
        subjectType: 'department',
        subjectRef: CHILD_A,
        includeChildren: true,
      }],
    })).resolves.toBeUndefined()
    await expect(assertElearningRulesWithinAdminScope(db, {
      orgId: ORG_A,
      actorId: MANAGER,
      isGlobalAdmin: false,
      rules: [{
        subjectType: 'department',
        subjectRef: ROOT_OUTSIDE,
        includeChildren: false,
      }],
    })).rejects.toMatchObject({ code: 'target_out_of_scope' })
  })

  it('enforces append-only scope identity and one-way complete revocation in PostgreSQL', async () => {
    await replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'scope state guard fixture',
      scopes: [{ departmentId: ROOT_OUTSIDE, includeChildren: false }],
    })
    const row = await pool.query(
      `SELECT id FROM elearning_admin_scopes
       WHERE org_id = $1 AND user_id = $2
         AND directory_department_id = $3 AND revoked_at IS NULL`,
      [ORG_A, MANAGER, ROOT_OUTSIDE],
    )
    const id = row.rows[0]?.id as string
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    await expectSqlState('P0001', (client) => client.query(
      `DELETE FROM elearning_admin_scopes WHERE org_id = $1 AND id = $2`,
      [ORG_A, id],
    ))
    await expectSqlState('P0001', (client) => client.query(
      `UPDATE elearning_admin_scopes SET include_children = TRUE
       WHERE org_id = $1 AND id = $2`,
      [ORG_A, id],
    ))
    await replaceElearningAdminScopes(db, {
      orgId: ORG_A,
      actorId: OWNER,
      targetUserId: MANAGER,
      reason: 'one-way scope revoke fixture',
      scopes: [],
    })
    await expectSqlState('P0001', (client) => client.query(
      `UPDATE elearning_admin_scopes
       SET revocation_reason = 'second revocation'
       WHERE org_id = $1 AND id = $2`,
      [ORG_A, id],
    ))
  })
})

describe('e-learning object collaboration ACL', () => {
  it('allows owner/global-admin grants but no grant-by-delegation', async () => {
    await expect(replaceElearningObjectAcl(db, {
      orgId: ORG_A,
      actorId: OWNER,
      isGlobalAdmin: false,
      object: { courseId: COURSE_A },
      granteeUserId: COLLABORATOR,
      reason: 'track collaborator',
      actions: ['track'],
    })).resolves.toMatchObject({ duplicate: false, actions: ['track'] })
    await expect(replaceElearningObjectAcl(db, {
      orgId: ORG_A,
      actorId: OWNER,
      isGlobalAdmin: false,
      object: { courseId: COURSE_A },
      granteeUserId: COLLABORATOR,
      reason: 'same collaborator',
      actions: ['track'],
    })).resolves.toMatchObject({ duplicate: true, actions: ['track'] })

    let caught: unknown
    try {
      await replaceElearningObjectAcl(db, {
        orgId: ORG_A,
        actorId: COLLABORATOR,
        isGlobalAdmin: false,
        object: { courseId: COURSE_A },
        granteeUserId: MANAGER,
        reason: 'delegated grant is forbidden',
        actions: ['scope'],
      })
    } catch (error) {
      caught = error
    }
    expectCode(caught, 'forbidden')

    await expect(replaceElearningObjectAcl(db, {
      orgId: ORG_A,
      actorId: GLOBAL_ADMIN,
      isGlobalAdmin: true,
      object: { trainingPlanId: PLAN_A },
      granteeUserId: COLLABORATOR,
      reason: 'plan assignment collaborator',
      actions: ['assign'],
    })).resolves.toMatchObject({
      objectType: 'training_plan',
      actions: ['assign'],
    })
  })

  it('authorizes only the exact active action and revocation removes access', async () => {
    await expect(authorizeElearningObjectAction(db, {
      orgId: ORG_A,
      actorId: COLLABORATOR,
      isGlobalAdmin: false,
      object: { courseId: COURSE_A },
      action: 'track',
    })).resolves.toBeUndefined()
    await expect(authorizeElearningObjectAction(db, {
      orgId: ORG_A,
      actorId: COLLABORATOR,
      isGlobalAdmin: false,
      object: { courseId: COURSE_A },
      action: 'assign',
    })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(authorizeElearningObjectAction(db, {
      orgId: ORG_A,
      actorId: COLLABORATOR,
      isGlobalAdmin: false,
      object: { trainingPlanId: PLAN_A },
      action: 'track',
    })).rejects.toMatchObject({ code: 'forbidden' })

    await replaceElearningObjectAcl(db, {
      orgId: ORG_A,
      actorId: OWNER,
      isGlobalAdmin: false,
      object: { courseId: COURSE_A },
      granteeUserId: COLLABORATOR,
      reason: 'revoke course collaborator',
      actions: [],
    })
    await expect(authorizeElearningObjectAction(db, {
      orgId: ORG_A,
      actorId: COLLABORATOR,
      isGlobalAdmin: false,
      object: { courseId: COURSE_A },
      action: 'track',
    })).rejects.toMatchObject({ code: 'forbidden' })

    const history = await pool.query(
      `SELECT action, revoked_at IS NOT NULL AS revoked
       FROM elearning_object_acl
       WHERE org_id = $1 AND course_id = $2 AND grantee_user_id = $3`,
      [ORG_A, COURSE_A, COLLABORATOR],
    )
    expect(history.rows).toEqual([{ action: 'track', revoked: true }])
  })

  it('enforces append-only identity and one-way complete revocation in PostgreSQL', async () => {
    const active = await replaceElearningObjectAcl(db, {
      orgId: ORG_A,
      actorId: OWNER,
      isGlobalAdmin: false,
      object: { courseId: COURSE_A },
      granteeUserId: MANAGER,
      reason: 'state guard fixture',
      actions: ['scope'],
    })
    expect(active.duplicate).toBe(false)
    const row = await pool.query(
      `SELECT id FROM elearning_object_acl
       WHERE org_id = $1 AND course_id = $2 AND grantee_user_id = $3
         AND action = 'scope' AND revoked_at IS NULL`,
      [ORG_A, COURSE_A, MANAGER],
    )
    const id = row.rows[0]?.id as string
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    await expectSqlState('P0001', (client) => client.query(
      `DELETE FROM elearning_object_acl WHERE org_id = $1 AND id = $2`,
      [ORG_A, id],
    ))
    await expectSqlState('P0001', (client) => client.query(
      `UPDATE elearning_object_acl SET action = 'track'
       WHERE org_id = $1 AND id = $2`,
      [ORG_A, id],
    ))
    await replaceElearningObjectAcl(db, {
      orgId: ORG_A,
      actorId: OWNER,
      isGlobalAdmin: false,
      object: { courseId: COURSE_A },
      granteeUserId: MANAGER,
      reason: 'one-way revoke fixture',
      actions: [],
    })
    await expectSqlState('P0001', (client) => client.query(
      `UPDATE elearning_object_acl
       SET revocation_reason = 'second revocation'
       WHERE org_id = $1 AND id = $2`,
      [ORG_A, id],
    ))
  })
})

describe('teacher course visibility editor', () => {
  async function publishCourse(orgId: string, actorId: string, title: string): Promise<string> {
    const article = await storeElearningContentRevision(db, {
      orgId, actorId, requestId: randomUUID(), itemType: 'article',
      title, articleHtml: '<p>Lesson</p>', externalUrl: null,
    })
    const result = await publishElearningContentCourse(db, {
      orgId, actorId, title, requestId: randomUUID(),
      items: [{ itemType: 'article', contentRevisionId: article.contentRevisionId }],
    })
    return result.courseId
  }

  it('lists by title and exact course scope ACL, then removes access on revocation', async () => {
    const title = 'Scoped teacher course'
    const courseId = await publishCourse(ORG_A, OWNER, title)
    const otherTenant = await publishCourse(ORG_B, ORG_B_USER, title)
    const owner = { orgId: ORG_A, actorId: OWNER, isGlobalAdmin: false }
    const colleague = { ...owner, actorId: COLLABORATOR }
    const empty = { courseId, revision: 0, rules: [] }
    const search = { query: title, limit: 20 }
    const grant = {
      ...owner, object: { courseId }, granteeUserId: COLLABORATOR, reason: 'teacher access change',
    }
    expect(await listElearningScopeCourses(db, { ...owner, ...search })).toEqual({ items: [{ courseId, title }] })
    expect(await getElearningCourseScopeAuthorized(db, { ...owner, courseId })).toEqual(empty)
    await expect(getElearningCourseScopeAuthorized(db, { ...owner, courseId: otherTenant }))
      .rejects.toMatchObject({ code: 'not_found' })
    await replaceElearningObjectAcl(db, { ...grant, actions: ['assign'] })
    expect(await listElearningScopeCourses(db, { ...colleague, ...search })).toEqual({ items: [] })
    await expect(getElearningCourseScopeAuthorized(db, { ...colleague, courseId }))
      .rejects.toMatchObject({ code: 'forbidden' })
    await replaceElearningObjectAcl(db, { ...grant, actions: ['scope'] })
    expect(await listElearningScopeCourses(db, { ...colleague, ...search })).toEqual({ items: [{ courseId, title }] })
    expect(await getElearningCourseScopeAuthorized(db, { ...colleague, courseId })).toEqual(empty)
    await replaceElearningObjectAcl(db, { ...grant, actions: [] })
    expect(await listElearningScopeCourses(db, { ...colleague, ...search })).toEqual({ items: [] })
    await expect(getElearningCourseScopeAuthorized(db, { ...colleague, courseId }))
      .rejects.toMatchObject({ code: 'forbidden' })
  })

  it('searches only manageable people for the selected course, before taking the page limit', async () => {
    const courseId = await publishCourse(ORG_A, OWNER, 'Scoped people lookup')
    const actor = { orgId: ORG_A, actorId: COLLABORATOR, isGlobalAdmin: false }
    const grant = {
      orgId: ORG_A, actorId: OWNER, isGlobalAdmin: false, object: { courseId },
      granteeUserId: COLLABORATOR, reason: 'delegate audience management',
    }
    const search = (query: string, limit = 50) =>
      searchElearningCourseScopeAssignees(db, { ...actor, courseId, query, limit })
    await replaceElearningObjectAcl(db, { ...grant, actions: ['scope'] })
    const manage = { orgId: ORG_A, actorId: GLOBAL_ADMIN, targetUserId: COLLABORATOR, reason: 'department scope' }
    await replaceElearningAdminScopes(db, { ...manage, scopes: [{ departmentId: ROOT_A, includeChildren: false }] })
    expect((await search('', 1)).items.map(row => row.id)).toEqual([ROOT_USER])
    await replaceElearningAdminScopes(db, { ...manage, scopes: [{ departmentId: ROOT_A, includeChildren: true }] })
    expect((await search('')).items.map(row => row.id)).toEqual([CHILD_USER, ROOT_USER])
    const ids = [ROOT_USER, OUTSIDE_USER, ORG_B_USER]
    await pool.query("UPDATE users SET name = '张宁' WHERE id = ANY($1::text[])", [ids])
    try {
      vi.stubEnv('ELEARNING_ASSIGNEE_PINYIN_ENABLED', 'true')
      expect((await search('zhangning')).items.map(row => row.id)).toEqual([ROOT_USER])
      expect((await search('ZN')).items.map(row => row.id)).toEqual([ROOT_USER])
    } finally {
      vi.unstubAllEnvs()
      await pool.query('UPDATE users SET name = id WHERE id = ANY($1::text[])', [ids])
    }
    expect(await search(OUTSIDE_USER)).toEqual({ items: [] })
    expect(await search(ORG_B_USER)).toEqual({ items: [] })
    const foreignCourse = await publishCourse(ORG_B, ORG_B_USER, 'Other org')
    await expect(searchElearningCourseScopeAssignees(db, { ...actor, courseId: foreignCourse, query: '', limit: 1 }))
      .rejects.toMatchObject({ code: 'not_found' })
    await replaceElearningAdminScopes(db, { ...manage, scopes: [] })
    expect(await search('')).toEqual({ items: [] })
    await replaceElearningObjectAcl(db, { ...grant, actions: [] })
    await expect(search('')).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('commits one competing initial revision and closes only from the current revision', async () => {
    const courseId = await publishCourse(ORG_A, OWNER, 'Concurrent visibility')
    const admin = { courseId, orgId: ORG_A, actorId: GLOBAL_ADMIN, isGlobalAdmin: true }
    await replaceElearningAdminScopes(db, {
      orgId: ORG_A, actorId: GLOBAL_ADMIN, targetUserId: OWNER, reason: 'teacher department',
      scopes: [{ departmentId: ROOT_A, includeChildren: true }],
    })
    const writers = [{ ...admin, actorId: OWNER, isGlobalAdmin: false }, admin]
    const candidates = [ROOT_USER, CHILD_USER].map(subjectRef => [{
      subjectType: 'user' as const, subjectRef, includeChildren: false as const,
    }])
    const writes = await Promise.allSettled(writers.map((writer, i) => setElearningCourseScopeAuthorized(
      db, { ...writer, rules: candidates[i], reason: 'Open enrollment', expectedRevision: 0 },
    )))
    const winner = writes.findIndex(result => result.status === 'fulfilled')
    expect(winner).toBeGreaterThanOrEqual(0)
    expect(writes[1 - winner]).toMatchObject({ status: 'rejected', reason: { code: 'scope_conflict' } })
    expect(await getElearningCourseScopeAuthorized(db, admin)).toEqual({
      courseId, revision: 1, rules: candidates[winner],
    })
    await setElearningCourseScopeAuthorized(db, {
      ...admin, reason: 'Close enrollment', expectedRevision: 1, rules: [],
    })
    expect(await getElearningCourseScopeAuthorized(db, admin)).toEqual({ courseId, revision: 2, rules: [] })
  })

  it('returns a retryable conflict while a course is locked for sharing and writes only after release', async () => {
    const courseId = await publishCourse(ORG_A, OWNER, 'Busy visibility')
    const admin = { courseId, orgId: ORG_A, actorId: GLOBAL_ADMIN, isGlobalAdmin: true }
    const rules = [{ subjectType: 'user' as const, subjectRef: ROOT_USER, includeChildren: false as const }]
    const write = { ...admin, reason: 'Open enrollment', expectedRevision: 0, rules }
    // A blocking implementation would otherwise hang while this test holds the other transaction open.
    const writerPool = new Pool({ connectionString: DATABASE_URL, max: 1, statement_timeout: 5000 })
    const writer = new PoolDb(writerPool)
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM elearning_courses WHERE org_id = $1 AND id = $2 FOR SHARE', [ORG_A, courseId])
      await expect(setElearningCourseScopeAuthorized(writer, write)).rejects.toMatchObject({ code: 'scope_busy' })
      expect(await getElearningCourseScopeAuthorized(db, admin)).toEqual({ courseId, revision: 0, rules: [] })
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
      await writerPool.end()
    }
    await setElearningCourseScopeAuthorized(db, write)
    expect(await getElearningCourseScopeAuthorized(db, admin)).toEqual({ courseId, revision: 1, rules })
  })

  it('round-trips mixed rules with current names and withholds stale directory labels', async () => {
    const courseId = await publishCourse(ORG_A, OWNER, 'Mixed audience display')
    const admin = { courseId, orgId: ORG_A, actorId: GLOBAL_ADMIN, isGlobalAdmin: true }
    const userId = `${NS}-moved`
    await seedUser(userId, ORG_A)
    const email = `${userId}@elearning-admin.test`
    await pool.query('UPDATE users SET name = $2, email = $3 WHERE id = $1', [userId, '张宁', email])
    const departmentId = randomUUID()
    await pool.query(
      `INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name, full_path, is_active)
       VALUES ($1, $2, 'dingtalk', $3, '研发部', '总部/研发部', TRUE)`,
      [departmentId, INTEGRATION_A, `${NS}-dev`],
    )
    const rules = [
      { subjectType: 'department' as const, subjectRef: departmentId, includeChildren: true },
      { subjectType: 'user' as const, subjectRef: userId, includeChildren: false as const },
    ]
    await setElearningCourseScopeAuthorized(db, { ...admin, rules, expectedRevision: 0, reason: 'Select audience' })
    expect(await getElearningCourseScopeAuthorized(db, admin)).toEqual({ courseId, revision: 1, rules })
    const readLabels = () => getElearningCourseScopeAuthorized(db, { ...admin, includeLabels: true })
    expect(await readLabels()).toEqual({
      courseId, revision: 1, rules, labels: [
        { subjectType: 'department', subjectRef: departmentId, label: '研发部', detail: '总部/研发部' },
        { subjectType: 'user', subjectRef: userId, label: '张宁', detail: email },
      ],
    })
    await pool.query('UPDATE user_orgs SET is_active = FALSE WHERE org_id = $1 AND user_id = $2', [ORG_A, userId])
    await pool.query('INSERT INTO user_orgs (org_id, user_id, is_active) VALUES ($1, $2, TRUE)', [ORG_B, userId])
    await pool.query('UPDATE directory_departments SET is_active = FALSE WHERE id = $1', [departmentId])
    expect(await readLabels()).toEqual({ courseId, revision: 1, rules, labels: [] })
  })

  it('withholds existing audience rules outside a teacher’s management scope', async () => {
    const courseId = await publishCourse(ORG_A, OWNER, 'Private audience')
    const owner = { orgId: ORG_A, actorId: OWNER, isGlobalAdmin: false }
    await replaceElearningAdminScopes(db, {
      orgId: ORG_A, actorId: GLOBAL_ADMIN, targetUserId: OWNER, reason: 'single department',
      scopes: [{ departmentId: ROOT_A, includeChildren: false }],
    })
    await setElearningCourseScopeAuthorized(db, {
      ...owner, actorId: GLOBAL_ADMIN, isGlobalAdmin: true, courseId, expectedRevision: 0,
      rules: [{ subjectType: 'user', subjectRef: OUTSIDE_USER }], reason: 'Restricted audience',
    })
    await expect(getElearningCourseScopeAuthorized(db, { ...owner, courseId, includeLabels: true }))
      .rejects.toMatchObject({ code: 'target_out_of_scope' })
    const within = [{ subjectType: 'user' as const, subjectRef: ROOT_USER }]
    await expect(setElearningCourseScopeAuthorized(db, {
      ...owner, courseId, expectedRevision: 1, reason: 'Update audience', rules: within,
    })).rejects.toMatchObject({ code: 'target_out_of_scope' })
    await expect(setElearningCourseScopeAuthorized(db, {
      ...owner, courseId, reason: 'Legacy client update', rules: within,
    })).rejects.toMatchObject({ code: 'target_out_of_scope' })
    const admin = { ...owner, courseId, actorId: GLOBAL_ADMIN, isGlobalAdmin: true }
    expect((await getElearningCourseScopeAuthorized(db, admin)).revision).toBe(1)
    await setElearningCourseScopeAuthorized(db, {
      ...admin, expectedRevision: 1, reason: 'Return course to teacher', rules: within,
    })
    await setElearningCourseScopeAuthorized(db, {
      ...owner, courseId, expectedRevision: 2, reason: 'Close own audience', rules: [],
    })
    expect(await getElearningCourseScopeAuthorized(db, { ...owner, courseId }))
      .toEqual({ courseId, revision: 3, rules: [] })
  })
  it('searches eligible scope options in pinyin across pages and across only authorized departments', async () => {
    const courseId = await publishCourse(ORG_A, OWNER, 'Search audience options')
    const admin = { orgId: ORG_A, actorId: GLOBAL_ADMIN, courseId, isGlobalAdmin: true }
    const delegate = { ...admin, actorId: OWNER, isGlobalAdmin: false }
    const find = (
      type: 'user' | 'department' | 'position', query: string, actor = delegate, limit = 20,
    ) => searchElearningCourseScopeOptions(db, { ...actor, type, query, limit })
    const manage = { orgId: ORG_A, actorId: GLOBAL_ADMIN, targetUserId: OWNER, reason: 'Manage department' }
    await replaceElearningAdminScopes(db, { ...manage, scopes: [{ departmentId: ROOT_A, includeChildren: true }] })
    await pool.query(
      "UPDATE users SET name = '张三', email = id || '@placeholder.local' WHERE id = ANY($1::text[])",
      [[CHILD_USER, OUTSIDE_USER, ORG_B_USER]],
    )
    await pool.query(
      "UPDATE directory_departments SET name = '研发中心', full_path = '总部/研发中心' WHERE id = ANY($1::uuid[])",
      [[CHILD_A, ROOT_OUTSIDE, ROOT_ORG_B]],
    )
    const person = { id: CHILD_USER, label: '张三' }
    for (const q of ['张', 'zhangsan', 'ZS', 'Zhang San', CHILD_USER]) {
      expect(await find('user', q)).toEqual({ items: [person] })
    }
    expect(await find('user', 'placeholder.local')).toEqual({ items: [] })
    const dept = { id: CHILD_A, label: '研发中心', detail: '总部/研发中心' }
    for (const q of ['研发', 'yanfazhongxin', 'YFZX', CHILD_A]) {
      expect(await find('department', q)).toEqual({ items: [dept] })
    }
    const { items: browsed } = await find('department', '')
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
    expect(browsed.sort(byId)).toEqual([dept, { id: ROOT_A, label: 'Root A' }].sort(byId))
    await expect(find('position', '')).rejects.toMatchObject({ code: 'target_out_of_scope' })
    await pool.query(
      "UPDATE directory_accounts SET title = ' 工程师 ' WHERE id IN (SELECT directory_account_id FROM directory_account_links WHERE local_user_id = $1)",
      [CHILD_USER],
    )
    await pool.query(
      "UPDATE directory_accounts SET title = '外部岗位' WHERE integration_id = $1",
      [INTEGRATION_B],
    )
    expect(await find('position', 'gcs', admin)).toEqual({ items: [{ id: '工程师', label: '工程师' }] })
    expect(await find('position', '', admin)).toEqual({ items: [{ id: '工程师', label: '工程师' }] })

    // The matching name is past the first FETCH, and ID/name/email literal search cannot match it.
    await pool.query(
      `INSERT INTO directory_departments (integration_id, provider, external_department_id, name, is_active)
       SELECT $1, 'dingtalk', 'page-' || n, 'AAA测试', TRUE FROM generate_series(1, 260) n`,
      [INTEGRATION_A],
    )
    expect(await find('department', 'yanfazhongxin', admin, 1)).toEqual({
      items: [{ ...dept, id: [CHILD_A, ROOT_OUTSIDE].sort()[0] }],
    })
    const { rows: pageIds } = await pool.query<{ id: string }>(
      `SELECT id::text AS id FROM directory_departments
       WHERE integration_id = $1 AND name = 'AAA测试' ORDER BY id LIMIT 21`, [INTEGRATION_A],
    )
    const nextPage = await searchElearningCourseScopeOptions(db, {
      ...admin, type: 'department', query: 'ceshi', limit: 1, offset: 20,
    })
    expect(nextPage).toEqual({ items: [{ id: pageIds[20].id, label: 'AAA测试' }], hasMore: true })
    const orderedIds = [CHILD_A, ROOT_OUTSIDE].sort()
    for (const query of ['研发中心', 'yanfazhongxin', 'yfzx']) {
      const page = (offset: number, actor = admin) => searchElearningCourseScopeOptions(db, {
        ...actor, type: 'department', query, limit: 1, offset,
      })
      expect(await page(0)).toEqual({ items: [{ ...dept, id: orderedIds[0] }], hasMore: true })
      expect(await page(1)).toEqual({ items: [{ ...dept, id: orderedIds[1] }], hasMore: false })
      expect(await page(2)).toEqual({ items: [], hasMore: false })
      expect(await page(0, delegate)).toEqual({ items: [dept], hasMore: false })
      expect(await page(1, delegate)).toEqual({ items: [], hasMore: false })
    }
    expect(await find('department', ROOT_ORG_B, admin)).toEqual({ items: [] })
    await replaceElearningAdminScopes(db, { ...manage, scopes: [] })
    expect(await find('department', '')).toEqual({ items: [] })
    expect(await find('user', 'ZS')).toEqual({ items: [] })
    await expect(find('department', '', { ...admin, courseId: COURSE_B })).rejects.toMatchObject({ code: 'not_found' })
    await expect(find('department', '', { ...delegate, actorId: CHILD_USER })).rejects.toMatchObject({ code: 'forbidden' })
  })
  it('keeps authorized homophones and namesakes individually addressable by ID', async () => {
    const courseId = await publishCourse(ORG_A, OWNER, 'Search namesakes')
    const actor = { orgId: ORG_A, actorId: GLOBAL_ADMIN, isGlobalAdmin: true, courseId }
    const users = [
      { id: ROOT_USER, label: '张宁' }, { id: CHILD_USER, label: '张宁' }, { id: OUTSIDE_USER, label: '章宁' },
    ].map(person => ({ ...person, detail: `${person.id}@example.test` }))
    for (const { id, label, detail } of [...users, { id: ORG_B_USER, label: '张宁', detail: `${ORG_B_USER}@example.test` }]) {
      await pool.query('UPDATE users SET name = $2, email = $3 WHERE id = $1', [id, label, detail])
    }
    const departments = [
      { id: ROOT_A, label: '研发部', detail: '东区/研发部' },
      { id: CHILD_A, label: '研发部', detail: '西区/研发部' },
      { id: ROOT_OUTSIDE, label: '研法部', detail: '总部/研法部' },
    ]
    for (const { id, label, detail } of [...departments, { id: ROOT_ORG_B, label: '研发部', detail: '东区/研发部' }]) {
      await pool.query('UPDATE directory_departments SET name = $2, full_path = $3 WHERE id = $1', [id, label, detail])
    }
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
    for (const [type, queries, expected] of [
      ['user', ['zhangning', 'ZN'], users], ['department', ['yanfabu', 'YFB'], departments],
    ] as const) {
      for (const query of queries) {
        const { items } = await searchElearningCourseScopeOptions(db, { ...actor, type, query, limit: 20 })
        expect(items.sort(byId)).toEqual([...expected].sort(byId))
      }
    }
  })

})
