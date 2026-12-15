import '../helpers/assert-rbac-optional-off'
import { randomUUID } from 'node:crypto'
import type express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'
import { MetaSheetServer } from '../../src/index'
import { poolManager } from '../../src/integration/db/connection-pool'
import { pendingSourceRegistry } from '../../src/services/pending-source-registry'
import { completeTask, createTask } from '../../src/services/task-records'
import {
  dropTaskM4Fixtures,
  seedOrgMembers,
  seedTaskActor,
  signTaskToken,
  TASK_FIXTURE_MEMBER_ROLE,
  type SeededTaskActor,
} from '../helpers/task-m4-fixtures'
import { assertTaskResponse } from '../helpers/task-openapi-shape'

/**
 * The todo center's task source under the production wiring: the file boots `MetaSheetServer` and
 * registers nothing by hand. Token roles carry no permission list, so access is decided by the
 * database lookups. Test names start with `todo-source|`.
 */

if (process.env.EXPECT_DB !== '1') {
  throw new Error('task-todo-source.db.test.ts requires EXPECT_DB=1')
}
if (process.env.TASKS_ENABLED !== 'true') {
  throw new Error('task-todo-source.db.test.ts requires TASKS_ENABLED=true')
}

const ORG_PREFIX = 'org_tasks_todosrc_'
const stamp = randomUUID().replace(/-/g, '').slice(0, 12)
const handlerTemplateKey = `todo-handler-${stamp}`
const ORG_A = `${ORG_PREFIX}a_${stamp}`
const ORG_B = `${ORG_PREFIX}b_${stamp}`
const ITEMS = '/api/todo/items'
const COUNT = '/api/todo/count'
const BADGE = '/api/tasks/pending-count'
const PENDING = '/api/tasks/pending'
const FORBIDDEN_BODY = '{"error":"Insufficient permissions"}'
const APPROVAL_NODE = 'approval_a'

const seededUsers: string[] = []
const seededRoles: string[] = []
const seededInstances: string[] = []

const creatorId = `usr_creator_${stamp}`
const otherId = `usr_other_${stamp}`

const pinned = usePinnedServer()

function db() {
  return poolManager.get()
}

async function actor(label: string, codes: string[], taskAccess: boolean, orgId = ORG_A): Promise<SeededTaskActor> {
  const seeded = await seedTaskActor({ label, stamp, orgId, codes, admission: taskAccess })
  seededUsers.push(seeded.userId)
  seededRoles.push(seeded.roleId)
  return seeded
}

function get(path: string, bearer: string) {
  return request(pinned.url()).get(path).set('Authorization', `Bearer ${bearer}`)
}

// A write that names an assignee now requires that person to be able to use tasks (both task codes
// and task access enabled). Most viewers here hold `tasks:read` only, so their assignee rows are
// written the way an earlier assignment left them, as task-rbac-trust.db.test.ts does; the seeded
// org members (`creatorId`, `otherId`) are still named through createTask.
async function assignedTask(assignees: string[], extra: Record<string, unknown> = {}, orgId = ORG_A): Promise<string> {
  const named = assignees.filter((userId) => userId === creatorId || userId === otherId)
  const created = await createTask({
    orgId,
    creatorId,
    title: `todo source ${randomUUID()}`,
    assignees: named,
    completionMode: 'all',
    ...extra,
  })
  for (const userId of assignees.filter((id) => !named.includes(id))) {
    await db().query(
      'INSERT INTO task_assignees (task_id, user_id, assigned_by) VALUES ($1, $2, $3)',
      [created.id, userId, creatorId],
    )
  }
  return created.id
}

/** A pending approval instance on which `userId` holds a user seat. */
async function approvalSeat(userId: string): Promise<string> {
  const id = `todosrc-${randomUUID()}`
  seededInstances.push(id)
  await db().query(
    `INSERT INTO approval_instances (id, status, source_system, published_definition_id, current_node_key, org_id)
     VALUES ($1, 'pending', 'platform', NULL, $2, $3)`,
    [id, APPROVAL_NODE, ORG_A],
  )
  await db().query(
    `INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, node_key, is_active)
     VALUES ($1, 'user', $2, $3, TRUE)`,
    [id, userId, APPROVAL_NODE],
  )
  return id
}

function nextWeek(): string {
  return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function ids(body: { items: Array<{ id: string }> }): string[] {
  return body.items.map((item) => item.id).sort()
}

beforeAll(async () => {
  await db().query(
    `INSERT INTO permissions (code, name, description)
     VALUES ('approvals:read', 'Approvals Read', 'read')
     ON CONFLICT (code) DO NOTHING`,
  )
  await seedOrgMembers(ORG_A, [creatorId, otherId])
  seededUsers.push(creatorId, otherId)
  const server = new MetaSheetServer({
    port: 0,
    host: '127.0.0.1',
    pluginDirs: [],
    manageProcessSignals: false,
  })
  pinned.setApp((server as unknown as { app: express.Express }).app)
}, 60000)

afterAll(async () => {
  if (seededInstances.length > 0) {
    await db().query('DELETE FROM approval_assignments WHERE instance_id = ANY($1::text[])', [seededInstances])
    await db().query('DELETE FROM approval_instances WHERE id = ANY($1::text[])', [seededInstances])
  }
  await db().query('DELETE FROM approval_templates WHERE key = $1', [handlerTemplateKey])
  await dropTaskM4Fixtures({ orgPrefix: ORG_PREFIX, userIds: seededUsers, roleIds: seededRoles })
})

describe('todo center task source under the production wiring', () => {
  it('todo-source|with the task routes on, the server registers approval, handler and task sources', () => {
    expect(pendingSourceRegistry.sourceNames()).toEqual(['approval', 'handler', 'task'])
  })

  it('todo-source|a viewer with task access sees their open tasks; the badge number stays separate', async () => {
    const reader = await actor('reader1', ['tasks:read'], true)
    const dueLater = await assignedTask([reader.userId], { dueDate: nextWeek(), timeZone: 'Asia/Shanghai' })
    const noDue = await assignedTask([reader.userId])
    const finished = await assignedTask([reader.userId])
    await completeTask({ orgId: ORG_A, actorId: reader.userId, taskId: finished })
    await assignedTask([otherId])

    const items = await get(ITEMS, reader.bearer)
    expect(items.status).toBe(200)
    expect(items.body.sources).toEqual({ task: 'ok' })
    assertTaskResponse('GET', ITEMS, items.status, items.body)
    expect(ids(items.body)).toEqual([dueLater, noDue].sort())
    for (const item of items.body.items) {
      expect(item.source).toBe('task')
      expect(item.href).toBe(`/tasks/${item.id}`)
    }

    const count = await get(COUNT, reader.bearer)
    expect(count.status).toBe(200)
    assertTaskResponse('GET', COUNT, count.status, count.body)
    expect(count.body).toEqual({ count: 2, sources: { task: 'ok' } })

    const badge = await get(BADGE, reader.bearer)
    expect(badge.status).toBe(200)
    expect(badge.body).toEqual({ count: 0 })
  })

  it('todo-source|returns an all-day stored date and null time through both pending endpoints', async () => {
    const reader = await actor('reader11', ['tasks:read'], true)
    const taskId = await assignedTask([reader.userId], { dueDate: '2031-01-03', timeZone: 'Asia/Shanghai' })

    for (const path of [ITEMS, PENDING]) {
      const response = await get(path, reader.bearer).set('x-viewer-time-zone', 'Pacific/Auckland')
      expect(response.status).toBe(200)
      expect(response.body.items).toEqual([expect.objectContaining({
        id: taskId,
        dueDate: '2031-01-03',
        dueTime: null,
        dueAt: '2031-01-03T15:59:59.999Z',
      })])
    }
  })

  it('todo-source|the badge setting does not change the center count', async () => {
    const writer = await actor('writer2', ['tasks:read', 'tasks:write'], true)
    await assignedTask([writer.userId], { dueDate: nextWeek(), timeZone: 'Asia/Shanghai' })
    await assignedTask([writer.userId])

    const patched = await request(pinned.url())
      .patch('/api/task-settings')
      .set('Authorization', `Bearer ${writer.bearer}`)
      .send({ badgeScope: 'off' })
    expect(patched.status).toBe(200)

    const count = await get(COUNT, writer.bearer)
    expect(count.body).toEqual({ count: 2, sources: { task: 'ok' } })
    const badge = await get(BADGE, writer.bearer)
    expect(badge.body).toEqual({ count: 0, badgeScope: 'off' })
  })

  it('todo-source|task access alone shows no approval source, even with a seat on an approval', async () => {
    const reader = await actor('reader3', ['tasks:read'], true)
    const instance = await approvalSeat(reader.userId)

    const items = await get(ITEMS, reader.bearer)
    expect(items.status).toBe(200)
    expect(items.body.sources).toEqual({ task: 'ok' })
    expect(ids(items.body)).not.toContain(instance)
    const count = await get(COUNT, reader.bearer)
    expect(count.body).toEqual({ count: 0, sources: { task: 'ok' } })
  })

  it('todo-source|approval access alone shows no task source, even when assigned to a task', async () => {
    const approver = await actor('approver4', ['approvals:read'], false)
    const task = await assignedTask([approver.userId])
    const instance = await approvalSeat(approver.userId)

    const items = await get(ITEMS, approver.bearer)
    expect(items.status).toBe(200)
    assertTaskResponse('GET', ITEMS, items.status, items.body)
    expect(items.body.sources).toEqual({ approval: 'ok', handler: 'ok' })

    expect(ids(items.body)).toEqual([instance])
    expect(ids(items.body)).not.toContain(task)
    const count = await get(COUNT, approver.bearer)
    expect(count.body).toEqual({ count: 1, sources: { approval: 'ok', handler: 'ok' } })
  })

  it('todo-source|an active process step is scoped to the current organization, member, role and round', async () => {
    const user = await actor('handler', ['approvals:read'], false)
    const role = await actor('handler-role', [], false)
    await db().query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [user.userId, role.roleId])
    await db().query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [user.userId, ORG_B])
    const id = await approvalSeat(user.userId)
    const graph = { nodes: [{ key: APPROVAL_NODE, type: 'handler' }] }
    await db().query(
      `WITH template AS (
         INSERT INTO approval_templates (key, name, status) VALUES ($1, 'Process', 'published') RETURNING id
       ), version AS (
         INSERT INTO approval_template_versions (template_id, version, status)
         SELECT id, 1, 'published' FROM template RETURNING id, template_id
       ), published AS (
         INSERT INTO approval_published_definitions (template_id, template_version_id, runtime_graph)
         SELECT template_id, id, $2::jsonb FROM version RETURNING id
       )
       UPDATE approval_instances SET published_definition_id = (SELECT id FROM published) WHERE id = $3`,
      [handlerTemplateKey, JSON.stringify(graph), id],
    )
    await db().query(
      `INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, node_key, is_active)
       VALUES ($1, 'role', $2, $3, TRUE), ($1, 'source_queue', 'approvals:read', $3, TRUE)`,
      [id, role.roleId, APPROVAL_NODE],
    )
    async function checkInbox(bearer: string, expected: string[]) {
      const items = await get(`${ITEMS}?sources=handler`, bearer).set('x-tenant-id', ORG_A).expect(200)
      expect(items.body.sources).toEqual({ handler: 'ok' })
      expect(ids(items.body)).toEqual(expected)
      await get(`${COUNT}?sources=handler`, bearer).expect(200, { count: expected.length, sources: { handler: 'ok' } })
    }
    await checkInbox(user.bearer, [id])
    await get(`${COUNT}?sources=approval`, user.bearer).expect(200, { count: 0, sources: { approval: 'ok' } })
    await checkInbox(signTaskToken(user.userId, user.roleId, ORG_B), [])
    const noOrg = signTaskToken(user.userId, user.roleId, '')
    await get(`${COUNT}?sources=handler`, noOrg).set('x-tenant-id', ORG_A)
      .expect(200, { count: 0, sources: { handler: 'unavailable' } })
    await db().query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1 AND org_id = $2', [user.userId, ORG_A])
    await checkInbox(user.bearer, [])
    await db().query('UPDATE user_orgs SET is_active = TRUE WHERE user_id = $1 AND org_id = $2', [user.userId, ORG_A])
    await db().query("UPDATE approval_assignments SET entry_epoch = 1 WHERE instance_id = $1 AND assignment_type = 'user'", [id])
    await checkInbox(user.bearer, [])
    await db().query("UPDATE approval_assignments SET is_active = FALSE WHERE instance_id = $1 AND assignment_type = 'user'", [id])
    const roleToken = signTaskToken(user.userId, role.roleId, ORG_A)
    await checkInbox(roleToken, [id])
    await db().query('DELETE FROM user_roles WHERE user_id = $1 AND role_id = $2', [user.userId, role.roleId])
    await checkInbox(roleToken, [])
  })

  it('todo-source|a task role without task access enabled gets the same 403 as the task routes', async () => {
    const reader = await actor('noentry5', ['tasks:read'], false)
    for (const path of [ITEMS, COUNT, '/api/tasks?view=assigned']) {
      const response = await get(path, reader.bearer)
      expect(response.status, path).toBe(403)
      expect(response.text, path).toBe(FORBIDDEN_BODY)
    }
  })

  it('todo-source|a viewer with neither code gets 403', async () => {
    const nobody = await actor('nobody6', [], false)
    for (const path of [ITEMS, COUNT]) {
      const response = await get(path, nobody.bearer)
      expect(response.status, path).toBe(403)
      expect(response.text, path).toBe(FORBIDDEN_BODY)
    }
  })

  it('todo-source|an administrator sees all three sources', async () => {
    const admin = await actor('admin6', [], false)
    await db().query(`INSERT INTO roles (id, name) VALUES ('admin', 'admin') ON CONFLICT (id) DO NOTHING`)
    await db().query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [admin.userId, 'admin'])

    const items = await get(ITEMS, admin.bearer)
    expect(items.status).toBe(200)
    expect(items.body.sources).toEqual({ approval: 'ok', handler: 'ok', task: 'ok' })
    const count = await get(COUNT, admin.bearer)
    expect(count.body.sources).toEqual({ approval: 'ok', handler: 'ok', task: 'ok' })
  })

  it('todo-source|rows are limited to the organization of the session', async () => {
    const reader = await actor('reader7', ['tasks:read'], true, ORG_B)
    await db().query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [reader.userId, ORG_A])
    const task = await assignedTask([reader.userId])

    const plain = await get(ITEMS, reader.bearer)
    expect(plain.body.sources).toEqual({ task: 'ok' })
    expect(ids(plain.body)).toEqual([])

    const withHeader = await get(ITEMS, reader.bearer).set('x-tenant-id', ORG_A)
    expect(withHeader.body.sources).toEqual({ task: 'ok' })
    expect(ids(withHeader.body)).toEqual([])

    // The row is there for a session in the row's organization.
    const inOrgA = await get(ITEMS, signTaskToken(reader.userId, reader.roleId, ORG_A))
    expect(ids(inOrgA.body)).toEqual([task])
  })

  it('todo-source|the sources query narrows what task access shows', async () => {
    const reader = await actor('reader8', ['tasks:read'], true)
    await assignedTask([reader.userId])

    const approvalOnly = await get(`${COUNT}?sources=approval`, reader.bearer)
    expect(approvalOnly.status).toBe(200)
    expect(approvalOnly.body).toEqual({ count: 0, sources: {} })

    const taskOnly = await get(`${COUNT}?sources=task`, reader.bearer)
    expect(taskOnly.body).toEqual({ count: 1, sources: { task: 'ok' } })

    const repeated = await get(`${COUNT}?sources=task&sources=approval`, reader.bearer)
    expect(repeated.status).toBe(200)
    expect(repeated.body).toEqual({ count: 1, sources: { task: 'ok' } })
  })

  it('todo-source|organization comes from the session, not from request metadata', async () => {
    const reader = await actor('reader9', ['tasks:read'], true)
    const task = await assignedTask([reader.userId])
    const noOrgToken = signTaskToken(reader.userId, reader.roleId, '')

    for (const send of [
      (path: string) => get(path, noOrgToken).set('x-tenant-id', ORG_A),
      (path: string) => get(path, noOrgToken),
    ]) {
      const items = await send(ITEMS)
      expect(items.status).toBe(200)
      expect(items.body.sources).toEqual({ task: 'unavailable' })
      expect(items.body.items).toEqual([])
      const count = await send(COUNT)
      expect(count.status).toBe(200)
      expect(count.body).toEqual({ count: 0, sources: { task: 'unavailable' } })
    }

    // The same person with an organization in the session sees the row.
    const withOrg = await get(ITEMS, reader.bearer)
    expect(ids(withOrg.body)).toEqual([task])
  })

  it('todo-source|a task I finished is not pending for me while another assignee is still open', async () => {
    const reader = await actor('reader10', ['tasks:read'], true)
    const task = await assignedTask([reader.userId, otherId])
    await completeTask({ orgId: ORG_A, actorId: reader.userId, taskId: task })

    const items = await get(ITEMS, reader.bearer)
    expect(ids(items.body)).toEqual([])

    const assigned = await get('/api/tasks?view=assigned', reader.bearer)
    expect(assigned.status).toBe(200)
    expect(ids(assigned.body)).toContain(task)
  })

  function finishPending(taskId: string, bearer: string, pending: unknown = { version: 1, completionMode: 'all' }) {
    return request(pinned.url()).post(`/api/tasks/${taskId}/complete`).set('Authorization', `Bearer ${bearer}`).send({ pending })
  }

  it('todo-source|all mode clears only my pending item and rejects replay at the same version', async () => {
    const first = await actor('quick1', ['tasks:read', 'tasks:write'], true)
    const second = await actor('quick2', ['tasks:read', 'tasks:write'], true)
    const task = await assignedTask([first.userId, second.userId])

    expect(ids((await get(ITEMS, first.bearer).expect(200)).body)).toEqual([task])
    await finishPending(task, first.bearer).expect(200, { done: false, version: 1 })
    await finishPending(task, first.bearer).expect(409, { error: { code: 'PENDING_CHANGED' } })
    await get(ITEMS, first.bearer).expect(200, { items: [], sources: { task: 'ok' } })
    await get(COUNT, first.bearer).expect(200, { count: 0, sources: { task: 'ok' } })
    expect(ids((await get(ITEMS, second.bearer).expect(200)).body)).toEqual([task])
    await get(COUNT, second.bearer).expect(200, { count: 1, sources: { task: 'ok' } })
    await finishPending(task, second.bearer).expect(200, { done: true, version: 2 })
  })

  it('todo-source|malformed pending conditions never fall back to unguarded completion', async () => {
    const writer = await actor('quick3', ['tasks:read', 'tasks:write'], true)
    const task = await assignedTask([writer.userId])
    for (const pending of [null, {}, { version: '1', completionMode: 'all' }, { version: 1, completionMode: 'some' }]) {
      await finishPending(task, writer.bearer, pending).expect(422, { error: { code: 'INVALID_PENDING' } })
    }
    await finishPending(task, writer.bearer, { version: 2, completionMode: 'all' })
      .expect(409, { error: { code: 'PENDING_CHANGED' } })
    expect(ids((await get(ITEMS, writer.bearer).expect(200)).body)).toEqual([task])
  })

  it('todo-source|a mode switch and removal of the creator from assignees both invalidate a pending completion', async () => {
    const creator = signTaskToken(creatorId, TASK_FIXTURE_MEMBER_ROLE, ORG_A)
    const task = await assignedTask([creatorId, otherId])
    const path = `/api/tasks/${task}`
    const auth = `Bearer ${creator}`
    await request(pinned.url()).patch(`${path}/completion-mode`).set('Authorization', auth).send({ completionMode: 'any' }).expect(200)
    await finishPending(task, creator).expect(409, { error: { code: 'PENDING_CHANGED' } })
    await request(pinned.url()).delete(`${path}/assignees/${creatorId}`).set('Authorization', auth).expect(200)
    await finishPending(task, creator, { version: 1, completionMode: 'any' })
      .expect(409, { error: { code: 'PENDING_CHANGED' } })
    // The original task detail action still permits this creator to complete an any-mode task.
    await request(pinned.url()).post(`${path}/complete`).set('Authorization', auth).send({}).expect(200, { done: true, version: 2 })
  })

  it('todo-source|a write-only assignee cannot complete via the inbox after losing read access', async () => {
    const writer = await actor('quick6', ['tasks:write'], true)
    const task = await assignedTask([writer.userId])
    await finishPending(task, writer.bearer).expect(403, FORBIDDEN_BODY)
    await request(pinned.url()).post(`/api/tasks/${task}/complete`).set('Authorization', `Bearer ${writer.bearer}`)
      .send({}).expect(200, { done: true, version: 2 })
  })

  it('todo-source|pending completion preserves write permission and organization boundaries', async () => {
    const reader = await actor('quick4', ['tasks:read'], true)
    const outsider = await actor('quick5', ['tasks:read', 'tasks:write'], true, ORG_B)
    const task = await assignedTask([reader.userId, outsider.userId])
    await finishPending(task, reader.bearer).expect(403, FORBIDDEN_BODY)
    await finishPending(task, outsider.bearer).expect(404, { error: { code: 'NOT_FOUND' } })
    expect(ids((await get(ITEMS, reader.bearer).expect(200)).body)).toEqual([task])
  })

  it('todo-source|a task dispatched through createTask to a person with task access is in their center', async () => {
    // `otherId` holds task access from seedOrgMembers (the shared fixture role), so createTask names
    // them directly; earlier cells left other open tasks on them, hence no exact count here.
    const created = await createTask({
      orgId: ORG_A,
      creatorId,
      title: `todo source dispatched ${randomUUID()}`,
      assignees: [otherId],
      completionMode: 'all',
    })
    const otherBearer = signTaskToken(otherId, TASK_FIXTURE_MEMBER_ROLE, ORG_A)

    const items = await get(ITEMS, otherBearer)
    expect(items.status).toBe(200)
    expect(items.body.sources).toEqual({ task: 'ok' })
    expect(ids(items.body)).toContain(created.id)

    const pending = await get(PENDING, otherBearer)
    expect(pending.status).toBe(200)
    expect(ids(items.body)).toEqual(ids(pending.body))

    const count = await get(COUNT, otherBearer)
    expect(count.status).toBe(200)
    expect(count.body.sources).toEqual({ task: 'ok' })
    expect(count.body.count).toBe(pending.body.total)
    expect(count.body.count).toBe(items.body.items.length)
  })
})
