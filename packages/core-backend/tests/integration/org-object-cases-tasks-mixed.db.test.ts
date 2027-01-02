/** MO-S3 preparation, beside the row cases: one id of another organization under an object of the caller's own (MX-16). */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { saysWithoutIds } from '../org-isolation/entry-points/probes'
import { settleHomes } from '../org-isolation/object-cases/home-rule'
import { addItem, newComment, newGroup, newList, newListGroup, newTask, send } from '../org-isolation/object-cases/tasks'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const baseUrl = process.env.DATABASE_URL
const suite = baseUrl ? describe : describe.skip
const NOBODY = '00000000-0000-4000-8000-000000000000'

/**
 * Beyond one row's own path: the caller's own task, list or group, with one id (or one person) of another organization
 * under it. Each is paired with the same request made entirely of the caller's own.
 */
suite('MO-S3 object cases: another organization\'s id under an object of one\'s own (tasks)', () => {
  let fx: MultiOrgFixture

  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
    await settleHomes(fx)
  }, 600_000)
  afterAll(async () => { await fx?.close() }, 120_000)

  const rows = async (sql: string, params: unknown[]): Promise<string[]> =>
    (await fx.db.query(sql, params)).rows.map(row => JSON.stringify(row)).sort()
  const refused = (reply: Reply, status: number, code: string): void => {
    expect([reply.status, reply.data?.error?.code], reply.text.slice(0, 300)).toEqual([status, code])
  }

  it('MX-16 POST /api/tasks: an assignee of another organization is nobody', async () => {
    const title = 'cross-organization-assignee'
    const made = (): Promise<string[]> => rows('SELECT org_id FROM tasks WHERE title = $1', [title])
    const askers: ReadonlyArray<readonly [ActorKey, ActorKey]> = [['bMember', 'aMember'], ['aAdmin', 'bMember']]
    for (const [actor, person] of askers) {
      const reply = await fx.call(actor, 'POST', '/api/tasks', { body: { title, assignees: [fx.users[person]] } })
      refused(reply, 422, 'INACTIVE_ORG_MEMBER')
      const nobodys = await fx.call(actor, 'POST', '/api/tasks', { body: { title, assignees: [NOBODY] } })
      expect(saysWithoutIds(reply)).toBe(saysWithoutIds(nobodys))
    }
    expect(await made()).toEqual([])
    await send(fx, 'aMember', 'POST', '/api/tasks', { title, assignees: [fx.users.aAdmin] })
    expect(await made()).toHaveLength(1)
  })

  it('MX-16 POST /api/tasks/:id/assignees/:userId/replacement: nobody of another organization takes a part over', async () => {
    const task = await newTask(fx, 'b', { assignees: [fx.users.bAdmin] })
    const held = (): Promise<string[]> => rows('SELECT user_id FROM task_assignees WHERE task_id = $1', [task])
    const before = await held()
    const path = `/api/tasks/${task}/assignees/${fx.users.bAdmin}/replacement`
    refused(await fx.call('bMember', 'POST', path, { body: { userId: fx.users.aMember } }), 422, 'INACTIVE_ORG_MEMBER')
    expect(await held()).toEqual(before)
    await send(fx, 'bMember', 'POST', path, { userId: fx.users.bMember })
    expect(await held()).not.toEqual(before)
  })

  it.each([
    ['PATCH', { body: 'rewritten-from-outside' }],
    ['DELETE', undefined],
  ] as const)('MX-16 %s /api/tasks/:id/comments/:commentId: a comment of another organization is not one of my task\'s', async (method, body) => {
    const theirs = await newTask(fx, 'a')
    // Authored by the caller, so that nothing but which task (and organization) it hangs on stands in the way.
    const foreign = await newComment(fx, 'a', theirs)
    await fx.db.query('UPDATE task_comments SET author_id = $2 WHERE id = $1', [foreign, fx.users.bMember])
    const mine = await newTask(fx, 'b')
    const own = await newComment(fx, 'b', mine)
    const comment = (id: string): Promise<string[]> => rows('SELECT body, deleted_at FROM task_comments WHERE id = $1', [id])
    const before = await comment(foreign)
    refused(await fx.call('bMember', method, `/api/tasks/${mine}/comments/${foreign}`, { body }), 404, 'NOT_FOUND')
    expect(await comment(foreign)).toEqual(before)
    const ownBefore = await comment(own)
    await send(fx, 'bMember', method, `/api/tasks/${mine}/comments/${own}`, body)
    expect(await comment(own)).not.toEqual(ownBefore)
  })

  it('MX-16 task list routes: a task or a group of another organization is not one of my list\'s', async () => {
    const theirList = await newList(fx, 'a')
    const theirTask = await addItem(fx, 'a', theirList)
    const theirGroup = await newListGroup(fx, 'a', theirList)
    const list = await newList(fx, 'b')
    const task = await addItem(fx, 'b', list)
    const group = await newListGroup(fx, 'b', list)
    const theirs = (): Promise<string[]> => rows(`SELECT 'item' AS kind, task_id AS id, '' AS name FROM task_list_items WHERE list_id = $1
      UNION ALL SELECT 'group', id, name FROM task_groups WHERE list_id = $1
      UNION ALL SELECT 'placed', i.task_id, i.group_id FROM task_group_items i JOIN task_groups g ON g.id = i.group_id
        WHERE g.list_id = $1`, [theirList])
    const before = await theirs()
    const base = `/api/task-lists/${list}`
    refused(await fx.call('bMember', 'DELETE', `${base}/items/${theirTask}`), 404, 'NOT_FOUND')
    refused(await fx.call('bMember', 'PATCH', `${base}/groups/${theirGroup}`, { body: { name: 'renamed-from-outside' } }), 404, 'NOT_FOUND')
    refused(await fx.call('bMember', 'DELETE', `${base}/groups/${theirGroup}`), 404, 'NOT_FOUND')
    refused(await fx.call('bMember', 'PUT', `${base}/group-items/${theirTask}`, { body: { groupId: group } }), 404, 'NOT_FOUND')
    refused(await fx.call('bMember', 'PUT', `${base}/group-items/${task}`, { body: { groupId: theirGroup } }), 422, 'INVALID_GROUP')
    expect(await theirs()).toEqual(before)
    await send(fx, 'bMember', 'PUT', `${base}/group-items/${task}`, { groupId: group, position: 0 })
    await send(fx, 'bMember', 'PATCH', `${base}/groups/${group}`, { name: 'renamed-by-owner' })
    await send(fx, 'bMember', 'DELETE', `${base}/groups/${group}`)
    await send(fx, 'bMember', 'DELETE', `${base}/items/${task}`)
  })

  it('MX-16 personal groups: a group of another organization is not one of mine to place into or to order', async () => {
    const theirGroup = await newGroup(fx, 'a')
    const group = await newGroup(fx, 'b')
    const task = await newTask(fx, 'b', { assignees: [fx.users.bMember] })
    const theirs = (): Promise<string[]> => rows(`SELECT id, name, position, user_id FROM task_groups
      WHERE org_id = $1 AND scope = 'user'`, [fx.orgs.a])
    const before = await theirs()
    refused(await fx.call('bMember', 'PUT', `/api/task-groups/items/${task}`, { body: { groupId: theirGroup } }), 422, 'INVALID_GROUP')
    const own = (await fx.db.query(`SELECT id FROM task_groups WHERE org_id = $1 AND user_id = $2 AND scope = 'user'
      ORDER BY position, id COLLATE "C"`, [fx.orgs.b, fx.users.bMember])).rows.map(row => row.id as string)
    const mixed = [...own.slice(0, -1), theirGroup]
    refused(await fx.call('bMember', 'PUT', '/api/task-groups/order', { body: { expectedOrder: mixed, order: [...mixed].reverse() } }),
      409, 'GROUP_ORDER_CONFLICT')
    expect(await theirs()).toEqual(before)
    await send(fx, 'bMember', 'PUT', `/api/task-groups/items/${task}`, { groupId: group, position: 0 })
    await send(fx, 'bMember', 'PUT', '/api/task-groups/order', { expectedOrder: own, order: [...own].reverse() })
  })

  it('MX-16 GET /api/tasks/people: a search finds nobody of another organization', async () => {
    const found = async (actor: ActorKey, term: string): Promise<string[]> => {
      const data = await send(fx, actor, 'GET', `/api/tasks/people?q=${encodeURIComponent(term)}`)
      return (data.items as Array<{ id: string }>).map(item => item.id)
    }
    expect(await found('aMember', fx.users.aAdmin)).toContain(fx.users.aAdmin)
    expect(await found('bMember', fx.users.aAdmin)).toEqual([])
    expect(await found('aAdmin', fx.users.bMember)).toEqual([])
    expect(await found('bMember', fx.users.bAdmin)).toContain(fx.users.bAdmin)
    // Every account of the fixture carries this in its name.
    const everyone = await found('bMember', 's2a_')
    expect(everyone).toContain(fx.users.bAdmin)
    expect(everyone).not.toContain(fx.users.aMember)
    expect(everyone).not.toContain(fx.users.aAdmin)
  })
})
